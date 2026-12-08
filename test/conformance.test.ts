import { compileHosts, resolveHost } from "../src/core/hosts.ts";
import hostSource from "../data/hosts.json";
// Replays conformance/*.jsonl against the TypeScript runtime; see conformance/README.md for the contract.
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { basename, dirname, join, posix, win32 } from "node:path";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { argKeys, checkRow } from "../src/loop/log.ts";
import { normalizeUsage } from "../src/loop/usage.ts";
import type { UsageObservation } from "../src/loop/usage.ts";
import { exportEvidence } from "../src/loop/evidence.ts";
import { validateEvidence } from "../src/loop/evidence-schema.ts";
import { loadConfig } from "../src/loop/config.ts";
import { createWorkTracker, effectiveWorkPattern } from "../src/loop/work.ts";
import { errorSignature } from "../src/loop/learn.ts";
import { scrub, scrubRule } from "../src/loop/scrub.ts";
// Namespace imports let baseline replay fail the positive load assertion before new seams are used.
import * as logRuntime from "../src/loop/log.ts";
import * as replayRules from "../src/core/evaluate.ts";
import { isLearnedStopSource, isOffer, stopMatcherSource } from "../src/core/offer.ts";
import { applyProposal, evidenceRows, evidenceState, learn, openLog, outcomesByHash, review, summarize, verdictRow, type EvidenceState, type Outcome } from "../src/loop/index.ts";
import type { LoadResult } from "../src/core/load.ts";
import { evaluate, factBlock, inspectFlow, loadReflexes, outsideOf, parseBinding, parseFlow, parsePackManifest, parseReflex, parseSubagentBinding, projectKey, sha256 } from "../src/core/index.ts";
import * as coreFlows from "../src/core/flow.ts";
import { createFlowRuntime, FLOW_TYPE, FLOW_STUCK_TYPE } from "../src/runtime/index.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import type { Config, EvidenceExportV1, ExternalFlowObservation, FlowClaim, FlowSnapshot, HostProvider, LogRow, Proposal, ReflexEvent } from "../src/types.ts";
import { createReflexExtension } from "../src/omp/index.ts";
import type { SessionState } from "../src/omp/state.ts";
import { makePi } from "./omp/fake-host.ts";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import * as ts from "typescript";
import { hosts, type ReplayRow } from "./replay-conformance.ts";
import { replayOmp } from "./omp-replay-conformance.ts";
import { dispatchText, toolTargets } from "../src/omp/targets.ts";
import { runPredictionCases } from "./core/judge-fixture.ts";
import { runPredictionParseCases } from "./core/prediction-parse-fixture.ts";
import { runForecastCases } from "./forecast-conformance.ts";
import { compileSkill, gate, lower, segment, type IR } from "../scripts/compile-skill.ts";
import { parseDirectives } from "../scripts/compile/directives.ts";
import { runShadowSafety } from "../scripts/compile/shadow-safety.ts";
import { checkG2Readiness } from "../scripts/compile/g2-readiness.ts";
import { compiledProvenance } from "../src/loop/dashboard.ts";
import { trustHashes } from "../src/loop/index.ts";
import { pausedFlag as antigravityPausedFlag, runAntigravityHook } from "../src/antigravity/adapter.ts";
import { pausedFlag as codexPausedFlag, runCodexHook } from "../src/codex/adapter.ts";
import { pausedFlag as hermesPausedFlag, runHermesHook } from "../src/hermes/adapter.ts";
import { pausedFlag as openclawPausedFlag, runOpenClawHook } from "../src/openclaw/adapter.ts";
import { journalPath, readJournal } from "../src/hooks/journal.ts";
import { cleanDirs, fixture, sha, type Cand } from "./scripts/shadow-analyzer-fixture.ts";

const REPO = join(import.meta.dir, "..");
const DIR = join(REPO, "conformance");
// Raw UTF-8 bytes, strict decoding, no newline translation; a BOM is kept so it fails JSON.parse instead of vanishing.
// A blank line is empty or only ASCII space/tab/CR; every other line (a lone U+FEFF or U+0085 included) must parse as JSON.
const BLANK_LINE = /^[ \t\r]*$/;
const decode = (bytes: Uint8Array): string => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const utf8 = (path: string): string => decode(readFileSync(path));
const parseCorpus = (bytes: Uint8Array): unknown[] => decode(bytes).split("\n").filter((l) => !BLANK_LINE.test(l)).map((l) => JSON.parse(l));
const corpusRows = (name: string): unknown[] => parseCorpus(readFileSync(join(DIR, name)));
// An emptied or missing corpus must fail loudly: test.each over zero rows registers zero tests and passes.
const rows = <T>(name: string): T[] => {
 const out = corpusRows(name) as T[];
 if (out.length === 0) throw new Error(`conformance/${name} has no rows`);
 return out;
};
// Executed-row accounting: a row counts only after its replay body finished without throwing, so a deleted,
// skipped or silently empty replay leaves replays[name] below the corpus size and the guard block fails.
// Run the file whole: a name filter (-t) leaves unselected corpora unreplayed and fails the guard by design.
const replays = new Map<string, number>();
const replay = <T>(name: string, key: (r: T, i: number) => readonly [string | number, T]) =>
 (title: string, body: (id: string | number, r: T) => unknown, timeout?: number) =>
  test.each(rows<T>(name).filter((r) => name !== "flows.jsonl" || hosts(r as ReplayRow).includes("omp")).map(key))(title, async (id, r) => {
   await body(id, r);
   replays.set(name, (replays.get(name) ?? 0) + 1);
  }, timeout);
// Every corpus file and the test file that replays it in this runtime; the guard block at the end of this file enforces it.
// Only session-once.jsonl and session-spend.jsonl are replayed elsewhere (they need the OMP adapter harness); the guard runs those files and counts passes.
const CORPORA: Record<string, string> = {
 "hosts.jsonl": "test/conformance.test.ts",
 "args.jsonl": "test/conformance.test.ts",
 "bind.jsonl": "test/conformance.test.ts",
 "dispatch.jsonl": "test/conformance.test.ts",
 "evidence-export.jsonl": "test/conformance.test.ts",
 "facts.jsonl": "test/conformance.test.ts",
 "flow-check.jsonl": "test/conformance.test.ts",
 "flows.jsonl": "test/conformance.test.ts",
 "forecast.jsonl": "test/conformance.test.ts",
 "harness.jsonl": "test/conformance.test.ts",
 "offer.jsonl": "test/conformance.test.ts",
 "outcome-state.jsonl": "test/conformance.test.ts",
 "outcomes.jsonl": "test/conformance.test.ts",
 "packs.jsonl": "test/conformance.test.ts",
 "parse.jsonl": "test/conformance.test.ts",
 "prediction.jsonl": "test/conformance.test.ts",
 "prediction-parse.jsonl": "test/conformance.test.ts",
 "project-key.jsonl": "test/conformance.test.ts",
 "scrub.jsonl": "test/conformance.test.ts",
 "session-once.jsonl": "test/omp/adapter.test.ts",
 "session-spend.jsonl": "test/omp/adapter.test.ts",
 "signature.jsonl": "test/conformance.test.ts",
 "targets.jsonl": "test/conformance.test.ts",
 "work.jsonl": "test/conformance.test.ts",
 "usage.jsonl": "test/conformance.test.ts",
 "compile.jsonl": "test/conformance.test.ts",
 "providers.jsonl": "test/conformance.test.ts",
 "grammar-v11.jsonl": "test/conformance.test.ts",
 "kinds-and-params.jsonl": "test/conformance.test.ts",
 "pack-manifests.jsonl": "test/conformance.test.ts",
 "codex.jsonl": "test/conformance.test.ts",
 "antigravity.jsonl": "test/conformance.test.ts",
 "hermes.jsonl": "test/conformance.test.ts",
 "openclaw.jsonl": "test/conformance.test.ts",
};
const temps: string[] = [];
// Implicit/default home resolution (REFLEX_HOME, then ~/.reflex via HOME/USERPROFILE) is redirected to one sentinel for
// the whole file. Fixtures pass explicit temp homes; anything that falls back to a default lands here and is caught.
const realEnv = { ...process.env };
const sentinel = mkdtempSync(join(tmpdir(), "reflex-conf-sentinel-"));
const sentinelUser = join(sentinel, "user"); // generic account name: never becomes a username token
const sentinelReflex = join(sentinel, "reflex-home"); // deliberately not created: any default-home write creates it
mkdirSync(sentinelUser);
const HOME_VARS = {
 REFLEX_HOME: sentinelReflex,
 HOME: sentinelUser,
 USERPROFILE: sentinelUser,
 ANTIGRAVITY_CONFIG_DIR: join(sentinelUser, ".gemini", "config"),
 GEMINI_CONFIG: join(sentinelUser, ".gemini", "config"),
 GEMINI_CONFIG_DIR: join(sentinelUser, ".gemini", "config"),
 HERMES_HOME: join(sentinelUser, ".hermes"),
 OPENCLAW_STATE_DIR: join(sentinelUser, ".openclaw"),
 OPENCLAW_HOME: sentinelUser,
};
beforeAll(() => {
 Object.assign(process.env, HOME_VARS);
});
afterAll(() => {
 for (const k of Object.keys(HOME_VARS)) {
  if (realEnv[k] === undefined) delete process.env[k];
  else process.env[k] = realEnv[k];
 }
 for (const t of [sentinel, ...temps]) rmSync(t, { recursive: true, force: true });
});

type FileSpec = { content: string } | { from: string; replace?: [string, string][] };
const materialize = (spec: FileSpec): string => {
 if ("content" in spec) return spec.content;
 let text = utf8(join(DIR, spec.from));
 for (const [a, b] of spec.replace ?? []) text = text.replace(a, b);
 return text;
};
const attribution = (reason: string | undefined) => (reason === undefined ? null : (/— reflex (\S+)$/.exec(reason)?.[1] ?? reason));
const stepNames = (text: string) => [...text.matchAll(/Flow \S+, step "([^"]+)"/g)].map((m) => m[1]!).sort();

describe("conformance: usage", () => {
 type Row = { id: string; kind: "row" | "normalize"; row?: LogRow; valid?: boolean; host: "omp" | "claude-code"; message: unknown; expect: UsageObservation };
 replay<Row>("usage.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  if (r.kind === "normalize") expect(normalizeUsage(r.host, r.message)).toEqual(r.expect);
  else if (r.valid) expect(() => checkRow(r.row!)).not.toThrow();
  else expect(() => checkRow(r.row!)).toThrow();
 });
});

test("conformance: prediction and forecast", async () => {
 replays.set("prediction.jsonl", await runPredictionCases());
 replays.set("prediction-parse.jsonl", runPredictionParseCases());
 replays.set("forecast.jsonl", runForecastCases());
});

describe("conformance: packs", () => {
 // The shipped packs against a project root that wakes node-pnpm and python-uv, inject budget unlimited.
 type Row = { label?: string; event: "tool" | "result"; fields: Record<string, string>; fired: string[]; verdict: "block" | "ask" | "none" };
 const home = mkdtempSync(join(tmpdir(), "reflex-conf-packs-home-"));
 const root = mkdtempSync(join(tmpdir(), "reflex-conf-packs-root-"));
 temps.push(home, root);
 cpSync(join(REPO, "packs"), join(home, "packs"), { recursive: true });
 writeFileSync(join(root, "package.json"), "{}");
 writeFileSync(join(root, "pyproject.toml"), "");
 const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
 const config = { ...DEFAULT_CONFIG, injectBudget: 100_000 };
 test("every shipped rule loads cleanly", () => {
  expect(loaded.errors).toEqual([]);
 });
 replay<Row>("packs.jsonl", (r, i) => [i, r] as const)("row %i", (_i, r) => {
  const name = r.label ?? r.fields.command ?? r.fields.path ?? r.fields.text;
  const v = evaluate(loaded.reflexes, { event: r.event, fields: r.fields }, config);
  expect([name, v.fired.map((f) => f.reflex.id).sort()]).toEqual([name, r.fired]);
  expect([name, v.block ? "block" : v.ask ? "ask" : "none"]).toEqual([name, r.verdict]);
 });
});

describe("conformance: parse", () => {
 replay<{
  kind: "reflex" | "flow";
  content: string;
  error: string | null;
  warnings?: string[];
  matches?: string[];
  nonMatches?: string[];
  body?: string;
  stepBodies?: Record<string, string>;
  hash?: string;
  signals?: { fields: Record<string, string>; activeFlows?: { key: string; step: string }[]; hit: boolean }[];
  startSignals?: { fields: Record<string, string>; hit: boolean }[];
  stepSignals?: Record<string, { fields: Record<string, string>; hit: boolean }[]>;
 }>("parse.jsonl", (r, i) => [i, r] as const)("row %i", (_i, r) => {
  const out = r.kind === "flow" ? parseFlow(r.content, "f.md", "user") : parseReflex(r.content, "f.md", "user");
  if (r.error === null) {
   expect("message" in out ? out.message : null).toBeNull();
   if (r.warnings !== undefined) expect("warnings" in out ? out.warnings : []).toEqual(r.warnings);
   if (r.hash !== undefined) expect("hash" in out ? out.hash : "").toBe(r.hash);
   if (r.body !== undefined) expect("body" in out ? out.body : null).toBe(r.body);
   if (r.stepBodies !== undefined) expect("steps" in out ? Object.fromEntries(out.steps.map((st) => [st.name, st.body])) : null).toEqual(r.stepBodies);
   if ((r.signals !== undefined || r.matches !== undefined || r.nonMatches !== undefined) && !("match" in out)) {
    throw new Error("reflex matcher expectations require a reflex fixture");
   }
   if ((r.startSignals !== undefined || r.stepSignals !== undefined) && !("steps" in out)) {
    throw new Error("flow matcher expectations require a flow fixture");
   }
   if ("match" in out && out.match.kind === "regex") {
    const regex = new RegExp(out.match.regex.source, out.match.regex.flags.replace(/[gy]/g, ""));
    for (const text of r.matches ?? []) expect([text, regex.test(text)]).toEqual([text, true]);
    for (const text of r.nonMatches ?? []) expect([text, regex.test(text)]).toEqual([text, false]);
   }
   // signals drive the evaluator's regex gate (regexMatches) with the rule's own event — the
   // comma-AND form needs whole-signal fields, not one subject string.
   if (r.signals !== undefined && "match" in out) {
    for (const s of r.signals) {
     const res = s.activeFlows ? { activeFlows: s.activeFlows } : {};
     expect([
      JSON.stringify({ fields: s.fields, activeFlows: s.activeFlows }),
      replayRules.regexMatches(out, { event: out.on, fields: s.fields }, res),
     ]).toEqual([JSON.stringify({ fields: s.fields, activeFlows: s.activeFlows }), s.hit]);
    }
   }
   if (r.startSignals !== undefined && "steps" in out) {
    for (const s of r.startSignals) {
     const hit = out.start.event !== "parent" && coreFlows.matcherHits(out.start.match, s.fields, coreFlows.FLOW_DEFAULT_FIELD[out.start.event]);
     expect([JSON.stringify(s.fields), hit]).toEqual([JSON.stringify(s.fields), s.hit]);
    }
   }
   if (r.stepSignals !== undefined && "steps" in out) {
    for (const [stepName, cases] of Object.entries(r.stepSignals)) {
     const step = out.steps.find((st) => st.name === stepName);
     expect(step?.act).toBeDefined();
     for (const s of cases) {
      expect([stepName, JSON.stringify(s.fields), coreFlows.matcherHits(step!.act!, s.fields, "command")]).toEqual([stepName, JSON.stringify(s.fields), s.hit]);
     }
    }
   }
  } else expect("message" in out ? out.message : "").toContain(r.error);
 });
});

describe("conformance: grammar v1.1", () => {
 type Sig = { fields: Record<string, string>; paths?: string[]; args?: Record<string, unknown>; activeFlows?: { key: string; step: string }[]; hit: boolean };
 type FlowSessionStep = {
  signal: { event: "prompt" | "tool" | "result" | "stop" | "turn"; fields?: Record<string, string>; paths?: string[]; args?: Record<string, unknown>; call?: string; isError?: boolean };
  expect?: { block?: string | null; text?: string[]; facts?: Record<string, string>[] };
 };
 type Row =
  | { id: string; kind: "reflex"; content: string; error: string | null; signals?: Sig[] }
  | { id: string; kind: "flow"; content: string; error: string | null; startSignals?: Sig[]; stepSignals?: Record<string, Sig[]> }
  | { id: string; kind: "flow-session"; files: Record<string, FileSpec>; steps: FlowSessionStep[] };
 replay<Row>("grammar-v11.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  if (r.kind === "flow-session") {
   const home = mkdtempSync(join(tmpdir(), "reflex-conf-gv11-home-"));
   const root = mkdtempSync(join(tmpdir(), "reflex-conf-gv11-root-"));
   temps.push(home, root);
   for (const [name, spec] of Object.entries(r.files)) {
    const file = join(home, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, materialize(spec));
   }
   const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
   expect(loaded.errors).toEqual([]);
   let calls = 0;
   let seq = 0;
   const logged: Record<string, unknown>[] = [];
   const rt = createFlowRuntime({
    log: (row) => logged.push(row as unknown as Record<string, unknown>),
    persist: () => {},
    notify: () => {},
    config: () => DEFAULT_CONFIG,
    toolCalls: () => calls,
    paused: () => false,
    now: () => 1_700_000_000_000,
    runId: () => `gv11-run-${++seq}`,
   });
   rt.sync(loaded.flows);
   let counter = 0;
   for (let i = 0; i < r.steps.length; i++) {
    const step = r.steps[i]!;
    const ev = step.signal.event;
    const fields = step.signal.fields ?? {};
    const extra = { ...(step.signal.paths ? { paths: step.signal.paths } : {}), ...(step.signal.args ? { args: step.signal.args } : {}) };
    const call = step.signal.call ?? (ev === "tool" ? `call-${++counter}` : `call-${counter}`);
    logged.length = 0;
    let block: string | null = null;
    let text: string[] = [];
    if (ev === "turn") rt.turn();
    else if (ev === "stop") block = attribution(rt.stop());
    else {
     if (ev === "tool") calls++;
     rt.start(ev, fields, extra);
     if (ev === "tool") block = attribution(rt.guardTool(fields, call, extra));
     if (ev === "result") rt.result(call, fields.text ?? "", step.signal.isError === true);
     if (!block) text = stepNames(ev === "result" && rt.inFlight() ? "" : rt.stepText());
    }
    const facts = logged.filter((x) => x.event === "facts").map((x) => x.facts as Record<string, string>);
    if (step.expect?.block !== undefined) expect({ step: i, block }).toEqual({ step: i, block: step.expect.block });
    if (step.expect?.text !== undefined) expect({ step: i, text }).toEqual({ step: i, text: [...step.expect.text].sort() });
    if (step.expect?.facts !== undefined) expect({ step: i, facts }).toEqual({ step: i, facts: step.expect.facts });
   }
   return;
  }
  const out = r.kind === "flow" ? parseFlow(r.content, "f.md", "user") : parseReflex(r.content, "f.md", "user");
  if (r.error === null) {
   expect("message" in out ? out.message : null).toBeNull();
   if (r.kind === "reflex" && r.signals && "match" in out) {
    for (const s of r.signals) {
     const sig = { event: out.on, fields: s.fields, ...(s.paths ? { paths: s.paths } : {}), ...(s.args ? { args: s.args } : {}) };
     const res = s.activeFlows ? { activeFlows: s.activeFlows } : {};
     expect([r.id, JSON.stringify(s), replayRules.regexMatches(out, sig, res)]).toEqual([r.id, JSON.stringify(s), s.hit]);
    }
   }
   if (r.kind === "flow" && "steps" in out) {
    for (const s of r.startSignals ?? []) {
     const hit = out.start.event !== "parent" && coreFlows.matcherHits(out.start.match, s.fields, coreFlows.FLOW_DEFAULT_FIELD[out.start.event], { paths: s.paths, args: s.args });
     expect([r.id, JSON.stringify(s), hit]).toEqual([r.id, JSON.stringify(s), s.hit]);
    }
    for (const [stepName, cases] of Object.entries(r.stepSignals ?? {})) {
     const step = out.steps.find((st) => st.name === stepName);
     expect(step?.act).toBeDefined();
     for (const s of cases) {
      expect([r.id, stepName, JSON.stringify(s), coreFlows.stepActHits(step!, s.fields, { paths: s.paths, args: s.args })]).toEqual([r.id, stepName, JSON.stringify(s), s.hit]);
     }
    }
   }
  } else {
   expect([r.id, "message" in out ? out.message : ""]).toEqual([r.id, expect.stringContaining(r.error)]);
  }
 });
});

describe("conformance: kinds and params", () => {
 type EvalSig = { fields: Record<string, string>; kind?: string; model?: string; env?: string; activeFlows?: { key: string; step: string }[]; hit: boolean };
 type ParamStep = {
  signal: { event: "prompt" | "tool" | "result" | "stop" | "turn"; fields?: Record<string, string>; call?: string; isError?: boolean };
  expect?: { block?: string | null; text?: string[]; bodies?: Record<string, string>; facts?: Record<string, string>[] };
 };
 type Row =
  | { id: string; kind: "when-parse"; fileKind: "reflex" | "flow"; content: string; error: string | null; notError?: string }
  | { id: string; kind: "when-eval"; content: string; signals: EvalSig[] }
  | { id: string; kind: "bind"; text: string; home: string; platform: string; expect: { roots: string[] | null; flows: string[]; kind?: string; invalid?: true } | null }
  | { id: string; kind: "profile"; files: Record<string, string>; trusted: boolean; userHome?: string; expect: { errors: number; errorContains?: string; untrustedProfiles?: number; reflexCount?: number; kinds: Record<string, { roots: string[] | null; packs: string[] | null; flows: string[] | null }> } }
  | { id: string; kind: "param-check"; files: Record<string, FileSpec>; expect: { parseErrors: string[]; checkErrors?: Record<string, string[]> } }
  | { id: string; kind: "param-session"; files: Record<string, FileSpec>; runtimeContext?: { kind?: string; model?: string; env?: string }; steps: ParamStep[] };

 replay<Row>("kinds-and-params.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  if (r.kind === "when-parse") {
   const out = r.fileKind === "flow" ? parseFlow(r.content, "f.md", "user") : parseReflex(r.content, "f.md", "user");
   if (r.error === null) {
    expect("message" in out ? out.message : null).toBeNull();
   } else {
    const msg = "message" in out ? out.message : "";
    expect([r.id, msg]).toEqual([r.id, expect.stringContaining(r.error)]);
    if (r.notError) expect(msg).not.toContain(r.notError);
   }
   return;
  }
  if (r.kind === "when-eval") {
   const out = parseReflex(r.content, "f.md", "project");
   if ("message" in out) throw new Error(out.message);
   for (const s of r.signals) {
    const sig = { event: out.on, fields: s.fields };
    const res = {
     ...(s.kind !== undefined ? { kind: s.kind } : {}),
     ...(s.model !== undefined ? { model: s.model } : {}),
     ...(s.env !== undefined ? { env: s.env } : {}),
     ...(s.activeFlows !== undefined ? { activeFlows: s.activeFlows } : {}),
    };
    expect([r.id, JSON.stringify(s), replayRules.regexMatches(out, sig, res)]).toEqual([r.id, JSON.stringify(s), s.hit]);
   }
   return;
  }
  if (r.kind === "bind") {
   const p = r.platform === "win32" ? win32 : posix;
   const b = parseSubagentBinding(r.text, r.home, p);
   const actual = b === undefined ? null : {
    roots: b.write === undefined ? null : [...b.write.roots],
    flows: b.flows.map((f) => `${f.scope}/${f.id}`),
    ...(b.kind !== undefined ? { kind: b.kind } : {}),
    ...(b.invalid ? { invalid: true } : {}),
   };
   expect(actual).toEqual(r.expect);
   return;
  }
  if (r.kind === "profile") {
   const base = mkdtempSync(join(tmpdir(), "reflex-conf-prof-"));
   const home = join(base, "home");
   const root = join(base, "repo");
   const actualUserHome = r.userHome ? join(base, r.userHome) : homedir();
   mkdirSync(home, { recursive: true });
   mkdirSync(join(root, ".reflex"), { recursive: true });
   if (r.userHome) mkdirSync(actualUserHome, { recursive: true });
   temps.push(base);
   for (const [rel, raw] of Object.entries(r.files)) {
    const content = raw
     .replaceAll("<home>", home.replace(/\\/g, "/"))
     .replaceAll("<repo>", root.replace(/\\/g, "/"))
     .replaceAll("<userHome>", actualUserHome.replace(/\\/g, "/"));
    const target = rel.startsWith("home/") ? join(home, rel.slice(5)) : join(root, rel.slice(5));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
   }
   const loaded = loadReflexes({
    root,
    home,
    ...(r.userHome !== undefined ? { userHome: actualUserHome } : {}),
    project: { key: projectKey(root), root },
    isTrusted: () => r.trusted,
   });
   expect(loaded.errors).toHaveLength(r.expect.errors);
   if (r.expect.errorContains) expect(loaded.errors.map((e) => e.message).join("\n")).toContain(r.expect.errorContains);
   if (r.expect.untrustedProfiles !== undefined) expect(loaded.untrustedProfiles ?? []).toHaveLength(r.expect.untrustedProfiles);
   if (r.expect.reflexCount !== undefined) expect(loaded.reflexes).toHaveLength(r.expect.reflexCount);
   const gotKinds: Record<string, { roots: string[] | null; packs: string[] | null; flows: string[] | null }> = {};
   for (const [k, v] of Object.entries(loaded.profiles?.kinds ?? {})) {
    gotKinds[k] = {
     roots: v.write ? [...v.write.roots] : null,
     packs: v.packs ? [...v.packs] : null,
     flows: v.flows ? [...v.flows] : null,
    };
   }
   const normPath = (s: string) => {
    const replaced = s
     .replaceAll("<home>", home.replace(/\\/g, "/"))
     .replaceAll("<repo>", root.replace(/\\/g, "/"))
     .replaceAll("<userHome>", actualUserHome.replace(/\\/g, "/"));
    return process.platform === "win32" ? replaced.toLowerCase() : replaced;
   };
   const expectedKinds: typeof gotKinds = {};
   for (const [k, v] of Object.entries(r.expect.kinds)) {
    expectedKinds[k] = {
     roots: v.roots ? v.roots.map(normPath) : null,
     packs: v.packs,
     flows: v.flows,
    };
   }
   expect(gotKinds).toEqual(expectedKinds);
   return;
  }
  if (r.kind === "param-check") {
   const flows: ReturnType<typeof inspectFlow> extends infer R ? (R extends { flow: infer F } ? F : never)[] : never = [];
   const parseErrors: string[] = [];
   for (const [rel, spec] of Object.entries(r.files)) {
    const scope = rel.startsWith("packs/") ? "pack" : rel.startsWith("project/") ? "project" : "user";
    const res = inspectFlow(materialize(spec), rel, scope, true);
    if ("message" in res) parseErrors.push(res.message);
    else flows.push(res.flow);
   }
   expect(parseErrors.length).toBe(r.expect.parseErrors.length);
   for (const sub of r.expect.parseErrors) {
    expect(parseErrors.join("\n")).toContain(sub);
   }
   if (r.expect.checkErrors) {
    const reports = coreFlows.checkFlowInventory(flows, Object.keys(r.expect.checkErrors));
    for (const [k, codes] of Object.entries(r.expect.checkErrors)) {
     expect([k, reports.get(k)?.errors.map((e) => e.code as string) ?? []]).toEqual([k, codes]);
    }
   }
   return;
  }
  const home = mkdtempSync(join(tmpdir(), "reflex-conf-psess-home-"));
  const root = mkdtempSync(join(tmpdir(), "reflex-conf-psess-root-"));
  temps.push(home, root);
  for (const [name, spec] of Object.entries(r.files)) {
   const file = join(home, name);
   mkdirSync(dirname(file), { recursive: true });
   writeFileSync(file, materialize(spec));
  }
  const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
  expect(loaded.errors).toEqual([]);
  let calls = 0;
  let seq = 0;
  const logged: Record<string, unknown>[] = [];
  const rt = createFlowRuntime({
   log: (row) => logged.push(row as unknown as Record<string, unknown>),
   persist: () => {},
   notify: () => {},
   config: () => DEFAULT_CONFIG,
   toolCalls: () => calls,
   paused: () => false,
   now: () => 1_700_000_000_000,
   runId: () => `kp-run-${++seq}`,
   ...(r.runtimeContext ? { runtimeContext: () => r.runtimeContext! } : {}),
  });
  rt.sync(loaded.flows);
  let counter = 0;
  for (let i = 0; i < r.steps.length; i++) {
   const step = r.steps[i]!;
   const ev = step.signal.event;
   const fields = step.signal.fields ?? {};
   const call = step.signal.call ?? (ev === "tool" ? `call-${++counter}` : `call-${counter}`);
   logged.length = 0;
   let block: string | null = null;
   let text = "";
   if (ev === "turn") rt.turn();
   else if (ev === "stop") block = attribution(rt.stop());
   else {
    if (ev === "tool") calls++;
    rt.start(ev, fields);
    if (ev === "tool") block = attribution(rt.guardTool(fields, call));
    if (ev === "result") rt.result(call, fields.text ?? "", step.signal.isError === true);
    if (!block) text = ev === "result" && rt.inFlight() ? "" : rt.stepText();
   }
   const facts = logged.filter((x) => x.event === "facts").map((x) => x.facts as Record<string, string>);
   if (step.expect?.block !== undefined) expect({ step: i, block }).toEqual({ step: i, block: step.expect.block });
   if (step.expect?.text !== undefined) expect({ step: i, text: stepNames(text) }).toEqual({ step: i, text: [...step.expect.text].sort() });
   if (step.expect?.bodies !== undefined) {
    const bodies = Object.fromEntries([...text.matchAll(/Flow \S+, step "([^"]+)": ([^\n]*)/g)].map((m) => [m[1]!, m[2]!]));
    expect({ step: i, bodies }).toEqual({ step: i, bodies: step.expect.bodies });
   }
   if (step.expect?.facts !== undefined) expect({ step: i, facts }).toEqual({ step: i, facts: step.expect.facts });
  }
 });
});

describe("conformance: pack manifests", () => {
 type ParseExpect =
  | { ok: true; manifest: Record<string, unknown> }
  | { ok: false; errorContains: string };
 type Row =
  | { id: string; kind: "manifest-parse"; content: string; expectedDirName?: string; expect: ParseExpect }
  | {
   id: string;
   kind: "manifest-load";
   reflexVersion?: string;
   files: Record<string, string>;
   expect: {
    errors: number;
    errorContains?: string[];
    reflexes: string[];
    flows: string[];
    hasPackFiles: boolean;
    packFilesKeys?: string[];
    manifestKeys?: string[];
   };
  };

 replay<Row>("pack-manifests.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  if (r.kind === "manifest-parse") {
   const res = parsePackManifest(r.content, "pack.json", r.expectedDirName);
   if (r.expect.ok) {
    expect("message" in res ? res : null).toBeNull();
    expect(res).toEqual(r.expect.manifest as never);
   } else {
    expect("message" in res).toBe(true);
    if ("message" in res) expect(res.message).toContain(r.expect.errorContains);
   }
   return;
  }
  const base = mkdtempSync(join(tmpdir(), "reflex-conf-pm-"));
  const home = join(base, "home");
  const root = join(base, "root");
  mkdirSync(home, { recursive: true });
  mkdirSync(root, { recursive: true });
  temps.push(base);
  for (const [rel, content] of Object.entries(r.files)) {
   const target = join(home, rel);
   mkdirSync(dirname(target), { recursive: true });
   writeFileSync(target, content);
  }
  const loaded = loadReflexes({
   root,
   home,
   project: { key: projectKey(root), root },
   isTrusted: () => false,
   ...(r.reflexVersion !== undefined ? { reflexVersion: r.reflexVersion } : {}),
  });
  expect(loaded.errors).toHaveLength(r.expect.errors);
  const allMsgs = loaded.errors.map((e) => e.message).join("\n");
  for (const needle of r.expect.errorContains ?? []) expect(allMsgs).toContain(needle);
  expect(loaded.reflexes.map((x) => x.id).sort()).toEqual(r.expect.reflexes);
  expect(loaded.flows.map((x) => x.id).sort()).toEqual(r.expect.flows);
  if (r.expect.hasPackFiles) {
   expect(loaded.packFiles).toBeDefined();
   if (r.expect.packFilesKeys !== undefined) {
    expect([...loaded.packFiles!.keys()].sort()).toEqual(r.expect.packFilesKeys);
   }
  } else {
   expect(loaded.packFiles).toBeUndefined();
  }
  if (r.expect.manifestKeys !== undefined) {
   expect([...(loaded.packManifests?.keys() ?? [])].sort()).toEqual(r.expect.manifestKeys);
  }
 });
});

describe("conformance: facts", () => {
 replay<{ text: string; result: unknown }>("facts.jsonl", (r, i) => [i, r] as const)("row %i", (_i, r) => {
  expect(factBlock(r.text) ?? null).toEqual(r.result as NonNullable<ReturnType<typeof factBlock>> | null);
 });
});

describe("conformance: args", () => {
 replay<{ id: string; input: unknown; args: string[] | null }>("args.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  expect(argKeys(r.input) ?? null).toEqual(r.args);
 });
});

describe("conformance: targets", () => {
 replay<{ id: string; input: Record<string, unknown>; targets: string[] }>("targets.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  expect(toolTargets(r.input)).toEqual(r.targets);
 });
});

describe("conformance: dispatch", () => {
 replay<{ id: string; input: Record<string, unknown>; content: string | null }>("dispatch.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  expect(dispatchText(r.input) ?? null).toEqual(r.content);
 });
});

describe("conformance: bind", () => {
 type Row =
  | { id: string; kind: "parse"; text: string; home: string; platform: string; expect: string[] | null; note?: string }
  | { id: string; kind: "subagent"; text: string; home: string; platform: string; expect: { roots: string[] | null; flows: string[]; invalid?: true } | null; note?: string }
  | { id: string; kind: "outside"; roots: string[]; cwd: string; home: string; platform: string; call: { tool: string; targets: string[]; command?: string }; expect: string | null; note?: string };
 replay<Row>("bind.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  const p = r.platform === "win32" ? win32 : posix;
  if (r.kind === "parse") {
   const b = parseBinding(r.text, r.home, p);
   expect(b === undefined ? null : b.roots).toEqual(r.expect);
  } else if (r.kind === "subagent") {
   const b = parseSubagentBinding(r.text, r.home, p);
   const actual = b === undefined ? null : {
    roots: b.write === undefined ? null : [...b.write.roots],
    flows: b.flows.map((f) => `${f.scope}/${f.id}`),
    ...(b.invalid ? { invalid: true } : {}),
   };
   expect(actual).toEqual(r.expect);
   const wb = parseBinding(r.text, r.home, p);
   expect(wb === undefined ? null : [...wb.roots]).toEqual(r.expect === null ? null : r.expect.roots);
  } else expect(outsideOf({ roots: r.roots }, r.cwd, r.home, r.call, p) ?? null).toBe(r.expect);
 });
});

describe("conformance: work correlation", () => {
 // SPEC §9 work correlation: `bind` replays writer events through the tracker the OMP adapter uses;
 // `config` loads `workPattern` through the real config loader; `row` checks reader validity.
 type Event = { prompt?: string; pad?: number; padAfter?: number; tool?: string; result?: string; switch?: true; bind?: [string, string | null] | null };
 type Row = { id: string; kind: "bind" | "config" | "row"; pattern?: string; events?: Event[]; value?: unknown; effective?: string; row?: LogRow; valid?: boolean };
 replay<Row>("work.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  if (r.kind === "config") {
   const home = mkdtempSync(join(tmpdir(), "reflex-conf-work-"));
   temps.push(home);
   writeFileSync(join(home, "config.json"), JSON.stringify({ workPattern: r.value }));
   expect(loadConfig(home).workPattern).toBe(r.effective!);
   expect(effectiveWorkPattern(r.value)).toBe(r.effective!);
   return;
  }
  if (r.kind === "row") {
   if (r.valid) expect(() => checkRow(r.row!)).not.toThrow();
   else expect(() => checkRow(r.row!)).toThrow();
   return;
  }
  const tracker = createWorkTracker(effectiveWorkPattern(r.pattern ?? ""));
  let session = 1;
  let ts = 0;
  for (const event of r.events!) {
   if (event.switch) { session++; continue; }
   const row: LogRow = event.prompt !== undefined
    ? { ts: ts++, kind: "prompt", text: ".".repeat(event.pad ?? 0) + event.prompt + ".".repeat(event.padAfter ?? 0) }
    : event.tool !== undefined ? { ts: ts++, kind: "tool", tool: event.tool, call: `c${ts}` }
    : { ts: ts++, kind: "result", tool: event.result!, error: false, text: "", call: `c${ts}` };
   const stamped = tracker.stamp(`s${session}`, row) as { thread?: string; task?: string };
   const got = stamped.thread === undefined ? null : [stamped.thread, stamped.task ?? null];
   expect(got).toEqual(event.bind === null || event.bind === undefined ? null : [event.bind[0], event.bind[1] ?? null]);
   expect(() => checkRow(stamped as LogRow)).not.toThrow(); // every stamped row is a valid row
  }
 });
});

describe("conformance: signature", () => {
 replay<{ id: string; text: string; expect: string | null }>("signature.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  expect(errorSignature(r.text) ?? null).toBe(r.expect); // null: no admissible line (git chatter with no error:/fatal:)
 });
});

describe("conformance: scrub", () => {
 type Row = { id: string; text: string; home: string; expect: string; rule?: string; expectRule?: string; probe?: string; probeMiss?: string };
 replay<Row>("scrub.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  expect(scrub(r.text, r.home)).toBe(r.expect);
  expect(scrub(r.expect, r.home)).toBe(r.expect); // repeated scrubbing is idempotent
  if (r.rule !== undefined) {
   const scrubbed = scrubRule(r.rule, r.home);
   expect(scrubbed).toBe(r.expectRule!);
   const parsed = parseReflex(scrubbed, "learned.md", "project");
   expect("message" in parsed).toBe(false);
   if (!("message" in parsed)) {
    if (parsed.match.kind !== "regex") throw new Error("scrub fixture requires a regex matcher");
    if (r.probe !== undefined) {
     expect(parsed.match.regex.test(r.probe)).toBe(true);
     expect(parsed.match.regex.test(r.probeMiss!)).toBe(false);
     expect(scrubRule(scrubbed, r.home)).toBe(scrubbed);
    } else {
     expect(parsed.match.regex.test("e")).toBe(false);
     expect(parsed.match.regex.test("Error: bad token [redacted] and [redacted]")).toBe(true);
    }
   }
  }
 });
});

describe("conformance: offer", () => {
 // The canonical G4 verdict (JS semantics) and the seven generated learned-stop matcher sources (conformance/README.md).
 type Row = { id: string; text?: string; offer?: boolean; shape?: string; source?: string };
 const stopBlock = parseReflex(
  `---\non: stop\nmatch: text~${stopMatcherSource("want-me-to")}\ndo: block\nonce: session\nstate: shadow\n---\nYou offered a next step that is in scope.\n<!-- reflex: learned 2026-10-28T00:00:00.000Z · project=p · tool=stop · sig=want-me-to -->\n`,
  "offer.md",
  "project",
 );
 if ("message" in stopBlock) throw new Error(stopBlock.message);
 replay<Row>("offer.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  if (r.shape !== undefined) {
   expect(stopMatcherSource(r.shape)).toBe(r.source!);
   expect(r.source!.length).toBeLessThanOrEqual(300); // the loader's regex cap
   expect(isLearnedStopSource(r.source!)).toBe(true);
   return;
  }
  expect(isOffer(r.text!)).toBe(r.offer!);
  const v = evaluate([stopBlock], { event: "stop", fields: { text: r.text!, tools: "", tool_calls: "1" } }, DEFAULT_CONFIG);
  expect(v.fired).toHaveLength(r.offer! ? 1 : 0); // delivery fires iff the canonical verdict is an offer
 });
});


describe("conformance: outcome states", () => {
 type Row = { id: string; treated?: { n: number; recovered: number }; control?: { n: number; recovered: number }; harmed?: { treated: number; control: number }; followedOk?: number; followedFail?: number; min?: number; rejected?: boolean; expect: EvidenceState };
 replay<Row>("outcome-state.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  const o = (r.treated || r.control) ? {
   treated: r.treated ?? { n: 0, recovered: 0 },
   control: r.control ?? { n: 0, recovered: 0 },
   followedOk: r.followedOk ?? 0,
   followedFail: r.followedFail ?? 0,
   ...(r.harmed ? { harmed: r.harmed } : {}),
  } as Outcome : undefined;
  expect(evidenceState(o, { ...DEFAULT_CONFIG, outcomeMinSamples: r.min ?? DEFAULT_CONFIG.outcomeMinSamples }, r.rejected ?? false)).toBe(r.expect);
 });
});

describe("conformance: outcomes by hash", () => {
 type Arm = { n: number; recovered: number };
 type Row = { id: string; root?: string; rows: LogRow[]; expect: Record<string, { treated: Arm; control: Arm; followedOk: number; followedFail: number; harmed?: { treated: number; control: number } }> };
 replay<Row>("outcomes.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  // exact: a hash absent from `expect` must be absent from the result
  expect(Object.fromEntries(outcomesByHash(r.rows, r.root))).toEqual(r.expect);
 });
});

describe("conformance: evidence export", () => {
 type Row = { id: string; forbidden?: string[] } & (
  { value: unknown; expect: boolean } |
  { logs: LogRow[]; window: { start: number; end: number }; identity: { host: string; key: string }; expect: EvidenceExportV1[] | { reject: true } }
 );
 replay<Row>("evidence-export.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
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

describe("conformance: project key", () => {
 replay<{ id: string; root: string; remote?: string; expect: string }>("project-key.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  expect(projectKey(r.root, r.remote)).toBe(r.expect);
 });
});
describe("conformance: flow check", () => {
 type Row = { id: string; file?: string; removeSection?: string; content?: string; files?: Record<string, FileSpec>; root?: string; scope?: "user" | "project" | "pack"; space?: number; reachable?: number; transitions?: number; errors: string[]; errorMessages?: string[] };
 replay<Row>("flow-check.jsonl", (r) => [r.id, r] as const)("%s", (_id, r) => {
  let check;
  if (r.files) {
   const scope = r.scope ?? "user";
   const flows = Object.entries(r.files).map(([path, spec]) => {
    const out = inspectFlow(materialize(spec), path, scope, true);
    if ("message" in out) throw new Error(out.message);
    return out.flow;
   });
   const root = r.root ?? `${flows[0]!.scope}/${flows[0]!.id}`;
   check = coreFlows.checkFlowInventory(flows, [root]).get(root)!;
  } else {
   let text = r.content ?? utf8(join(DIR, r.file!));
   if (r.removeSection) text = text.replace(new RegExp(`## ${r.removeSection}\\r?\\n[\\s\\S]*?(?=## )`), "");
   const out = inspectFlow(text, "f.md", "user");
   if ("message" in out) throw new Error(out.message);
   check = out.check;
  }
  expect(check.errors.map((e) => e.code as string)).toEqual(r.errors);
  if (r.space !== undefined) expect(check.space).toBe(r.space);
  if (r.reachable !== undefined) expect(check.reachable).toBe(r.reachable);
  if (r.transitions !== undefined) expect(check.transitions).toBe(r.transitions);
  if (r.errorMessages !== undefined) expect(check.errors.map((e) => e.message)).toEqual(r.errorMessages);
 });
});

describe("conformance: flow sessions", () => {
 type Row = ReplayRow;
 replay<Row>("flows.jsonl", (r) => [r.id, r] as const)("%s", async (_id, r) => {
  const home = mkdtempSync(join(tmpdir(), "reflex-conf-home-"));
  const root = mkdtempSync(join(tmpdir(), "reflex-conf-root-"));
  temps.push(home, root);
  for (const [rel, spec] of Object.entries(r.files)) {
   mkdirSync(dirname(join(home, rel)), { recursive: true });
   writeFileSync(join(home, rel), materialize(spec));
  }
  if (r.config) writeFileSync(join(home, "config.json"), JSON.stringify(r.config));
  if (r.replay || r.steps.some((s) => ["branch", "fork", "compact", "pause", "resume"].includes(s.signal.event))) { await replayOmp(r, home, root); return; }
  let loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
  expect(loaded.errors.map((e) => basename(e.path)).sort()).toEqual(r.loadErrors ?? []);
  if (r.loadErrorMessages !== undefined) {
   // exact loader messages, with the temp home/root spelled `<home>` / `<root>` (either slash style, real or short path)
   const scrubPaths = (text: string) => {
    let out = text;
    for (const [dir, tag] of [[home, "<home>"], [root, "<root>"]] as const)
     for (const v of new Set([dir, realpathSync(dir)])) out = out.split(v).join(tag).split(v.replace(/\\/g, "/")).join(tag);
    return out;
   };
   expect(Object.fromEntries(loaded.errors.map((e) => [basename(e.path), scrubPaths(e.message)]).sort(([a], [b]) => (a! < b! ? -1 : 1)))).toEqual(r.loadErrorMessages);
  }
  const config = { ...DEFAULT_CONFIG, ...r.config };
  let calls = 0;
  // log rows are captured per step so `expect.divergence` ("step|reason|call") pins evidence, not only returned text
  const logged: LogRow[] = [];
  const persisted: { customType: string; data: unknown }[] = [];
  const nativeRequests: string[] = [];
  let generation = 0;
  const rt = createFlowRuntime({ log: (row) => { logged.push(row as unknown as LogRow); }, persist: (customType, data) => { persisted.push({ customType, data: structuredClone(data) }); }, notify: () => { }, config: () => config, toolCalls: () => calls, paused: () => r.paused === true, nativeToolChoice: () => r.nativeToolChoice ?? "unknown", requestTool: (tool) => { nativeRequests.push(tool); return true; }, ...(r.runIds ? { runId: () => {
   const id = r.runIds![generation++];
   if (!id) throw new Error("conformance runIds exhausted");
   return id;
  } } : {}) });
  rt.sync(loaded.flows);
  r.steps.forEach((step, i) => {
   const { event, fields = {}, call, isError } = step.signal;
   if (event === "branch" || event === "fork" || event === "compact" || event === "pause" || event === "resume") {
    throw new Error(`${r.id}: lifecycle signal must use the real-adapter replay handler`);
   }
   const got: Record<string, unknown> = {};
   logged.length = 0;
   const persistedBefore = persisted.length;
   for (const [name, content] of Object.entries(step.signal.edit ?? {})) {
    const path = join(home, name);
    if (content === null) rmSync(path);
    else writeFileSync(path, content);
   }
   if (event === "turn") rt.turn();
   else if (event === "stop") got.stop = attribution(rt.stop());
   else if (event === "restore") {
    // Persisted entries are the injected adapter's OMP-compatible subset; restore validates data.
    rt.restore(persisted.map((entry) => ({ type: "custom", ...entry })) as SessionEntry[]);
    rt.sync(loaded.flows);
   } else if (event === "reload") {
    loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
    rt.sync(loaded.flows);
   } else if (event === "async-result") {
    rt.asyncResult(step.signal.jobs ?? []);
    got.text = stepNames(rt.inFlight() ? "" : rt.stepText());
   }
   else {
    if (event === "tool") calls++;
    rt.start(event, fields);
    if (event === "tool") {
     const reason = rt.guardTool(fields, call);
     got.block = attribution(reason);
     got.reason = reason === undefined ? null : reason.split("\n— reflex")[0]!;
    }
    if (event === "result") rt.result(call, fields.text ?? "", isError === true, step.signal.phase, step.signal.job);
    if (!got.block) {
     // SPEC §13.6: a result delivers only when no other admitted call of the batch is in flight.
     const text = event === "result" && rt.inFlight() ? "" : rt.stepText();
     got.text = stepNames(text);
     got.bodies = Object.fromEntries([...text.matchAll(/Flow \S+, step "([^"]+)": ([^\n]*)/g)].map((m) => [m[1]!, m[2]!]));
    }
   }
   got.divergence = (logged as unknown as { event: string; step?: string; reason?: string; call?: string }[]).filter((x) => x.event === "divergence").map((x) => `${x.step ?? "-"}|${x.reason ?? "-"}|${x.call ?? "-"}`);
   const snapshot = [...persisted].reverse().find((entry) => {
    const data = entry.data;
    return entry.customType === FLOW_TYPE && (!r.root || (data !== null && typeof data === "object" && "key" in data && data.key === r.root));
   })?.data as FlowSnapshot | undefined;
   got.disposition = snapshot?.stack?.disposition;
   got.stack = snapshot?.stack?.frames.map((frame) => frame.key);
   got.yieldOwner = snapshot?.stack?.yieldOwner ?? null;
   got.forceStage = snapshot?.stack?.force?.stage;
   got.forceAttempts = snapshot?.stack?.force?.attempts;
   got.flowstuck = persisted.slice(persistedBefore).filter((entry) => entry.customType === FLOW_STUCK_TYPE).map((entry) => entry.data as Record<string, unknown>);
   got.nativeRequests = [...nativeRequests];
   if (snapshot?.stack) expect(snapshot.stack.frames[0]).toEqual({ key: snapshot.key, run: snapshot.run });
   const evidence = logged as unknown as { event: string; facts?: Record<string, string>; reason?: string }[];
   got.facts = evidence.filter((x) => x.event === "facts").map((x) => x.facts!);
   got.reject = evidence.filter((x) => x.event === "reject").map((x) => x.reason!);
   // Latest persisted snapshot per root; a Director snapshot holds pending jobs on whichever frame admitted them.
   const latest = new Map<string, FlowSnapshot>();
   for (const entry of persisted) if (entry.customType === FLOW_TYPE) latest.set((entry.data as FlowSnapshot).key, entry.data as FlowSnapshot);
   got.pending = [...latest.values()].flatMap((s) => (s.stack?.frames.map((frame) => frame.run) ?? [s.run]).flatMap((run) => (run.pendingJobs ?? []).map((job) => job.job))).sort();
   for (const [key, value] of Object.entries(step.expect ?? {})) {
    if (key === "flowstuck") {
     const records = value as Record<string, unknown>[];
     expect(got.flowstuck).toHaveLength(records.length);
     records.forEach((record, index) => expect((got.flowstuck as Record<string, unknown>[])[index]).toMatchObject(record));
     continue;
    }
    expect({ step: i, [key]: key === "text" && Array.isArray(value) ? [...value].sort() : value }).toEqual({ step: i, [key]: got[key] ?? (key === "text" ? [] : null) });
   }
  });
  // Deterministic in-process rows, but wall-clock — not logical timestamps — governs bun's guard:
  // one row exceeded the 5 s default in the 2026-10-27 final check (6878 ms, cause unattributed).
  // 30 s is a hang guard, not a performance contract (doctrine: #71/#75, "the cap is the contract,
  // not the speed").
 }, 30_000);
});

type HarnessExpected = { loaded: string[]; untrusted?: string[]; errors?: string[]; flows?: string[]; stopped?: ("project" | "home")[] };
type HarnessSignal = { event: ReflexEvent; fields: Record<string, string>; error?: boolean; edit?: Record<string, string | [string, string][]>; expect: { fired: string[]; injected: string[]; holdout: string[]; blocked?: string[] } };
type HarnessProposalSummary = { kind: Exclude<Proposal["kind"], "create">; id: string; verdict: boolean };
type HarnessLifecycleExpected = {
 poolProjects: number;
 homeEntries: string[];
 logFiles: number;
 outcome: { treated: { n: number; recovered: number }; control: { n: number; recovered: number }; followedOk: number; followedFail: number };
 proposals: HarnessProposalSummary[];
 apply: "applied" | "skipped" | "failed";
 exists: boolean;
 verdicts: number;
 retired: HarnessProposalSummary[];
 shadowProposals: HarnessProposalSummary[];
};
// `learnedInRepo`: the project learned directory is `<root>/.reflex/learned` (SPEC §7) instead of `<home>/learned/<key>`;
// `holdoutRule` (`scope/id`): the rule whose hash selects a replay's `sessionArm` session (default: the first harness rule).
type HarnessCommon = { id: string; files: Record<string, string>; config?: Partial<Config>; trustProject?: boolean; remote?: string; learnedInRepo?: boolean; holdoutRule?: string };
type HarnessRow =
 | (HarnessCommon & { kind: "load"; expect: HarnessExpected })
 | (HarnessCommon & { kind: "budget"; runs: { fill: string; entries: number; expect: HarnessExpected }[] })
 | (HarnessCommon & { kind: "replay"; sessionArm?: "control" | "treated"; expect: HarnessExpected; signals: HarnessSignal[] })
 | (HarnessCommon & { kind: "lifecycle"; expect: HarnessExpected & HarnessLifecycleExpected; episodes: { project: string; session: string; call: string; arm: "treated" | "control"; recovered?: boolean; resolved?: boolean; quoted?: boolean; summary?: boolean }[] })
 | (HarnessCommon & { kind: "dashboard"; trustProject: true; expect: HarnessExpected & { summary: string[] }; episodes: { sibling?: string; session: string; call: string; arm: "treated" | "control"; resolved?: boolean }[] })
 | (HarnessCommon & { kind: "pool"; logs: Record<string, (Record<string, unknown> | string)[]>; steps: { append?: Record<string, (Record<string, unknown> | string)[]>; write?: Record<string, (Record<string, unknown> | string)[]>; truncate?: Record<string, number>; remove?: string[] }[]; expect: { identities?: string[]; errors: string[]; bytes?: number | "appended" }[] });
const ruleNames = (rules: { scope: string; id: string }[]) => rules.map((r) => `${r.scope}/${r.id}`);
function harnessFixture(row: HarnessRow) {
 const home = mkdtempSync(join(tmpdir(), "reflex-conf-harness-home-"));
 const root = mkdtempSync(join(tmpdir(), "reflex-conf-harness-root-"));
 temps.push(home, root);
 const pathOf = (name: string) => join(name.startsWith("home/") || name === "home" ? home : root, ...name.split("/").slice(1));
 for (const [name, content] of Object.entries(row.files)) {
  const path = pathOf(name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
 }
 const learnedAt = row.learnedInRepo ? join(root, ".reflex", "learned") : join(home, "learned", projectKey(root));
 const load = () => loadReflexes({ root, home, project: { key: projectKey(root), root, remote: row.remote }, isTrusted: () => row.trustProject === true, ...(row.learnedInRepo ? { learnedDir: learnedAt } : {}) });
 return { home, root, pathOf, load, learnedAt };
}
function harnessLoaded(loaded: LoadResult, expected: HarnessExpected) {
 expect(ruleNames(loaded.reflexes)).toEqual(expected.loaded);
 if (expected.untrusted) expect(ruleNames(loaded.untrusted)).toEqual(expected.untrusted);
 if (expected.errors) expect(loaded.errors.map((e) => basename(e.path)).sort()).toEqual(expected.errors);
 if (expected.flows) expect(ruleNames(loaded.flows)).toEqual(expected.flows);
 if (expected.stopped) expect(loaded.stopped).toEqual(expected.stopped);
}

describe("conformance: harness", () => {
 replay<HarnessRow>("harness.jsonl", (r) => [r.id, r] as const)("%s", (_id, row) => {
  if (row.kind === "pool") {
   const home = mkdtempSync(join(tmpdir(), "reflex-conf-pool-"));
   temps.push(home);
   const logDir = join(home, "log");
   mkdirSync(logDir, { recursive: true });
   const serialize = (entries: (Record<string, unknown> | string)[]) =>
    entries.map((e) => (typeof e === "string" ? e : `${JSON.stringify(e)}\n`)).join("");
   const writeLog = (name: string, entries: (Record<string, unknown> | string)[], append: boolean) => {
    const text = serialize(entries);
    if (append) appendFileSync(join(logDir, name), text);
    else writeFileSync(join(logDir, name), text);
   };
   for (const [name, entries] of Object.entries(row.logs)) writeLog(name, entries, false);
   const cursor = new Map();
   row.steps.forEach((step, i) => {
    for (const [name, entries] of Object.entries(step.append ?? {})) writeLog(name, entries, true);
    for (const [name, entries] of Object.entries(step.write ?? {})) writeLog(name, entries, false);
    for (const [name, size] of Object.entries(step.truncate ?? {})) truncateSync(join(logDir, name), size);
    for (const name of step.remove ?? []) rmSync(join(logDir, name));
    const v = logRuntime.poolVerdicts(home, cursor);
    const e = row.expect[i]!;
    if (e.identities) expect([...v.identities].sort()).toEqual(e.identities);
    expect(v.errors).toEqual(e.errors);
    if (e.bytes === "appended") {
     expect(v.bytesRead).toBe(Buffer.byteLength(serialize(Object.values(step.append!)[0]!)));
    } else if (e.bytes !== undefined) expect(v.bytesRead).toBe(e.bytes);
   });
   return;
  }
  if (row.kind === "budget") {
   for (const run of row.runs!) {
    const fixture = harnessFixture(row);
    const dir = fixture.pathOf(run.fill);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < run.entries; i++) writeFileSync(join(dir, `filler-${i}.txt`), "");
    harnessLoaded(fixture.load(), run.expect);
   }
   return;
  }
  const config = { ...DEFAULT_CONFIG, ...row.config };
  const fixture = harnessFixture(row);
  if (row.kind === "dashboard") {
   // Sibling worktrees of one project share the log; only this worktree's rows are its
   // evidence (§10.2 ownership), so the summary must not count the sibling's outcomes.
   const learnedAt = join(fixture.root, ".reflex", "learned");
   const dashLoaded = loadReflexes({ root: fixture.root, home: fixture.home, project: { key: projectKey(fixture.root), root: fixture.root }, learnedDir: learnedAt, isTrusted: () => true });
   harnessLoaded(dashLoaded, row.expect);
   const lesson = dashLoaded.reflexes[0]!;
   const log = openLog(fixture.home, projectKey(fixture.root));
   let ts = Date.now();
   for (const episode of row.episodes) {
    const common = { session: episode.session, root: episode.sibling === undefined ? fixture.root : join(fixture.home, episode.sibling) };
    log.append({ kind: "tool", ts: ts++, tool: "bash", command: "uv run task.py", call: episode.call, ...common });
    log.append({ kind: "result", ts: ts++, tool: "bash", text: "missing", error: true, call: episode.call, ...common });
    log.append({
     kind: "fired", ts: ts++, reflex: lesson.id, hash: lesson.hash, event: "result", action: "inject",
     shadow: false, delivered: episode.arm === "treated", holdout: episode.arm === "control",
     snippet: lesson.body, call: episode.call, ...common,
    });
    if (episode.resolved === false) {
     log.append({ kind: "tool", ts: ts++, tool: "bash", command: "uv run task.py", call: "rec", ...common });
     log.append({ kind: "result", ts: ts++, tool: "bash", text: "missing", error: true, call: "rec", ...common });
    } else if (episode.resolved === true) {
     for (let i = 0; i < 5; i++) {
      log.append({ kind: "tool", ts: ts++, tool: "bash", command: "pytest -q", call: `after-${i}`, ...common });
      log.append({ kind: "result", ts: ts++, tool: "bash", text: "ok", error: false, call: `after-${i}`, ...common });
     }
    }
   }
   expect(summarize(evidenceRows({
    projectRules: dashLoaded.reflexes.filter((r) => r.scope === "project" && r.learned),
    harnessRules: [],
    projectRows: log.read(),
    config,
    root: fixture.root,
   }))).toEqual(row.expect.summary);
   return;
  }
  const loaded = fixture.load();
  harnessLoaded(loaded, row.expect!);
  const learnedDir = join(fixture.home, "learned", "_harness");
  if (row.kind === "replay") {
   const { resultRules, isHeldOut } = replayRules;
   let session = row.id;
   if (row.sessionArm !== undefined) {
    // first deterministic session on the requested side of the holdout share for the named (default: first harness) rule, production formula
    const lesson = loaded.reflexes.find((r) => (row.holdoutRule === undefined ? r.scope === "harness" : `${r.scope}/${r.id}` === row.holdoutRule))!;
    for (let i = 0; ; i++) {
     session = `conformance-${i}`;
     const heldOut = parseInt(sha256(`${session}\u0000${lesson.hash}`).slice(0, 8), 16) / 0x1_0000_0000 < config.holdout;
     if (heldOut === (row.sessionArm === "control")) break;
    }
   }
   const spent = new Set<string>(); // once: session allowances keyed by stable file path (#116): an edit re-hashes, never re-arms
   let rules = loaded.reflexes;
   for (const signal of row.signals!) {
    for (const [name, spec] of Object.entries(signal.edit ?? {})) {
     const path = fixture.pathOf(name);
     // array = first-occurrence replaces on the current file; string = full content (may add a file)
     const next = typeof spec === "string" ? spec : (spec as [string, string][]).reduce((text, [old, rep]) => text.replace(old, rep), readFileSync(path, "utf8"));
     mkdirSync(dirname(path), { recursive: true });
     writeFileSync(path, next);
    }
    if (signal.edit) rules = fixture.load().reflexes; // mid-session pack redeploy: files are re-read
    const held = new Set<string>();
    const armed = rules.map((r) => {
     // each scope's learned directory, as the delivery adapter picks it (harness lessons vs the project learned dir)
     if (isHeldOut(r, { session, learnedDir: r.scope === "harness" ? learnedDir : fixture.learnedAt, holdout: config.holdout })) {
      held.add(r.hash);
      return { ...r, state: "shadow" as const };
     }
     return spent.has(r.path) && r.once === "session" ? { ...r, state: "shadow" as const } : r;
    });
    const eligible = signal.event === "result" ? resultRules(armed, "foreign-lane", signal.error === true) : armed;
    const v = evaluate(eligible, { event: signal.event, fields: { ...signal.fields, error: signal.error ? "1" : "0" } }, config);
    const got = {
     fired: ruleNames(v.fired.map((f) => f.reflex)),
     injected: ruleNames(v.inject.map((f) => f.reflex)),
     holdout: ruleNames(v.fired.filter((f) => held.has(f.reflex.hash)).map((f) => f.reflex)),
     // the delivered block (a withheld or shadow stop rule is never one); only rows that pin it compare it
     ...(signal.expect.blocked === undefined ? {} : { blocked: ruleNames(v.block ? [v.block.reflex] : []) }),
    };
    expect(got).toEqual(signal.expect);
    for (const f of v.inject) spent.add(f.reflex.path);
   }
  }
  if (row.kind === "lifecycle") {
   const { readPool } = logRuntime;
   const lesson = loaded.reflexes[0]!;
   const sourcePaths = new Set<string>();
   let ts = Date.now();
   for (const episode of row.episodes!) {
    const root = join(fixture.home, episode.project);
    const log = openLog(fixture.home, projectKey(root));
    sourcePaths.add(log.path);
    const common = { session: episode.session, root };
    const missing = episode.summary ? "1 failed" : "missing";
    log.append({ kind: "tool", ts: ts++, tool: "bash", command: "uv run task.py", call: episode.call, ...common });
    log.append({ kind: "result", ts: ts++, tool: "bash", text: missing, error: true, call: episode.call, ...common });
    log.append({
     kind: "fired", ts: ts++, reflex: lesson.id, hash: lesson.hash, event: "result", action: "inject",
     shadow: false, delivered: episode.arm === "treated", holdout: episode.arm === "control",
     snippet: lesson.body, call: episode.call, ...common
    });
    if (episode.resolved !== undefined) {
     // advice endpoint (SPEC §10.2): `resolved` drives signature recurrence — false appends a
     // same-signature failure, true appends RECURRENCE_WINDOW (5) same-tool results without it
     // (on another subject, so the recovery endpoint stays unrecovered)
     if (!episode.resolved) {
      log.append({ kind: "tool", ts: ts++, tool: "bash", command: "uv run task.py", call: "rec", ...common });
      log.append({ kind: "result", ts: ts++, tool: "bash", text: missing, error: true, call: "rec", ...common });
     } else {
      if (episode.quoted) {
       log.append({ kind: "tool", ts: ts++, tool: "bash", command: "pytest -q", call: "quoted", ...common });
       log.append({ kind: "result", ts: ts++, tool: "bash", text: missing, error: false, call: "quoted", ...common });
      }
      for (let i = 0; i < 5; i++) {
       log.append({ kind: "tool", ts: ts++, tool: "bash", command: "pytest -q", call: `after-${i}`, ...common });
       log.append({ kind: "result", ts: ts++, tool: "bash", text: "ok", error: false, call: `after-${i}`, ...common });
      }
     }
    }
    if (episode.recovered) {
     log.append({ kind: "tool", ts: ts++, tool: "bash", command: "uv run task.py", call: "retry", ...common });
     log.append({ kind: "result", ts: ts++, tool: "bash", text: "ok", error: false, call: "retry", ...common });
    }
   }
   const sources = [...sourcePaths].map((path) => [path, readFileSync(path, "utf8")] as const);
   const pool = readPool(fixture.home);
   expect(pool.errors).toEqual([]);
   expect(pool.projects).toBe(row.expect!.poolProjects);
   expect(outcomesByHash(pool.rows).get(lesson.hash)).toEqual(row.expect!.outcome);
   const proposals = review({ reflexes: loaded.reflexes, rows: pool.rows, config, root: fixture.root, learnedDir, scope: "harness" });
   const summary = (items: Proposal[]) => items.flatMap((p) => p.kind === "create" ? [] : [{ kind: p.kind, id: p.reflex.id, verdict: p.kind === "delete" && p.verdict === true }]);
   expect(summary(proposals)).toEqual(row.expect!.proposals);
   const deletion = proposals.find((p) => p.kind === "delete")!;
   const applied = applyProposal(deletion, { root: fixture.root, learnedDir });
   expect(applied.status).toBe(row.expect!.apply);
   expect(existsSync(lesson.path)).toBe(row.expect!.exists);
   const tombstone = verdictRow(deletion, applied, { session: "reviewer", root: fixture.root });
   expect(tombstone?.kind).toBe("verdict");
   openLog(fixture.home, projectKey(fixture.root)).append(tombstone!);
   const rejected = readPool(fixture.home);
   expect(rejected.errors).toEqual([]);
   expect(rejected.rows.filter((r) => r.kind === "verdict")).toHaveLength(row.expect!.verdicts!);
   expect(readdirSync(learnedDir)).toEqual([]);
   for (const [path, content] of sources) expect(readFileSync(path, "utf8")).toBe(content);
   expect(readdirSync(fixture.home).sort()).toEqual(row.expect!.homeEntries);
   expect(readdirSync(join(fixture.home, "log"))).toHaveLength(row.expect!.logFiles!);

   // A new byte hash cannot resurrect the same identity in another project.
   const original = row.files["home/learned/_harness/lesson.md"]!;
   writeFileSync(lesson.path, original.replace("once: session\n", "once: session\nstate: active\n"));
   const foreign = mkdtempSync(join(tmpdir(), "reflex-conf-harness-foreign-"));
   temps.push(foreign);
   const reloaded = loadReflexes({ root: foreign, home: fixture.home, project: { key: projectKey(foreign), root: foreign }, isTrusted: () => false });
   harnessLoaded(reloaded, row.expect!);
   const renewed = reloaded.reflexes[0]!;
   expect(renewed.hash).not.toBe(lesson.hash);
   expect(summary(review({ reflexes: reloaded.reflexes, rows: rejected.rows, config, root: foreign, learnedDir, scope: "harness" }))).toEqual(row.expect!.retired);
   writeFileSync(lesson.path, original.replace("once: session\n", "once: session\nstate: shadow\n"));
   const shadow = fixture.load().reflexes[0]!;
   const shadowFires: LogRow[] = ["one", "two"].map((session) => ({
    ts: ts++, kind: "fired", reflex: shadow.id, hash: shadow.hash, event: "result", action: "inject",
    shadow: true, delivered: false, snippet: shadow.body, session, root: foreign,
   }));
   expect(summary(review({ reflexes: [shadow], rows: [...rejected.rows, ...shadowFires], config, root: foreign, learnedDir, scope: "harness" }))).toEqual(row.expect!.shadowProposals);
   expect(readdirSync(learnedDir)).toEqual(["lesson.md"]);
  }
  // The budget fixture creates 2 × 1025 files; one row overran even 30 s of actual Windows wall
  // clock in the 2026-10-27 final check (38455 ms, cause unattributed). 60 s is a hang guard, not
  // a loader-performance contract (#71/#75).
 }, 60_000);
});

// Syntax-level scanners (the TypeScript compiler API, already a devDependency): comments and string prose are never imports.
const sourceOf = (text: string) => ts.createSourceFile("m.ts", text, ts.ScriptTarget.Latest, true);
const HOST_API = "@oh-my-pi/pi-coding-agent"; // provided by OMP at runtime, only ever as `import type`
type ModuleRef = { spec: string; typeOnly: boolean };
const moduleRefs = (text: string): ModuleRef[] => {
 const out: ModuleRef[] = [];
 const visit = (node: ts.Node): void => {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) out.push({ spec: node.moduleSpecifier.text, typeOnly: node.importClause?.isTypeOnly === true });
  else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) out.push({ spec: node.moduleSpecifier.text, typeOnly: node.isTypeOnly });
  else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) out.push({ spec: node.moduleReference.expression.text, typeOnly: node.isTypeOnly });
  else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) out.push({ spec: node.argument.literal.text, typeOnly: true });
  else if (ts.isCallExpression(node) && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0]) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) out.push({ spec: node.arguments[0].text, typeOnly: false });
  ts.forEachChild(node, visit);
 };
 visit(sourceOf(text));
 return out;
};
const offendingImports = (files: Record<string, string>): string[] =>
 Object.entries(files).flatMap(([file, text]) =>
  moduleRefs(text).filter((m) => !(m.spec.startsWith(".") || m.spec.startsWith("node:") || (m.spec === HOST_API && m.typeOnly))).map((m) => `${file}: ${m.spec}`));
const declaredRuntimeDependencies = (pkg: Record<string, unknown>): string[] =>
 ["dependencies", "optionalDependencies", "peerDependencies", "bundledDependencies", "bundleDependencies"].flatMap((field) => {
  const v = pkg[field];
  return Array.isArray(v) ? v.map(String) : v && typeof v === "object" ? Object.keys(v) : [];
 });
const srcFiles = (): Record<string, string> =>
 Object.fromEntries((readdirSync(join(REPO, "src"), { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => [f, utf8(join(REPO, "src", f))]));

describe("conformance: hosts", () => {
 type Row = { id: string; rules?: unknown[]; query?: { host: string; version?: string }; expect?: Record<string, unknown>; error?: string };
 replay<Row>("hosts.jsonl", (r) => [r.id, r])("%s", (_id, row) => {
  const compile = () => compileHosts(row.rules ? { schemaVersion: 1, rules: row.rules } : hostSource);
  if (row.error) { expect(compile).toThrow(row.error); return; }
  const profile = resolveHost(compile(), row.query!.host, row.query!.version);
  const isCapability = (key: string): key is keyof typeof profile => Object.hasOwn(profile, key);
  for (const [key, value] of Object.entries(row.expect!)) {
   if (!isCapability(key)) throw new Error(`unknown expected host capability: ${key}`);
   expect(value).toEqual(profile[key]);
  }
 });
});
describe("conformance: compile", () => {
 type CompileRow =
  | { id: string; kind: "segment"; lf: string; crlf: string; expect: { name: string; description: string; units: { line: number; text: string }[] } }
  | { id: string; kind: "directive"; skill: string; expect: { errorContains?: string; errors?: string[]; hasProfile?: boolean; profile?: Record<string, unknown>; coveragePct?: number; unobservableCount?: number; inlineConditionalCount?: number; admitted?: boolean } }
  | { id: string; kind: "lower-gate"; skill: string; pointerBudgetChars?: number; expect: { admitted: boolean; problemContains?: string; state?: string; hasBodyTokens?: boolean; hasThinPointer?: boolean; mustContainFiles?: string[]; forbidFlowFile?: boolean; flowIncludes?: string[]; childIncludes?: string[]; ruleIncludes?: string[] } }
  | { id: string; kind: "gate-negative"; skill: string; ir: IR; expect: { admitted: false; problemContains: string } }
  | { id: string; kind: "shadow-safety"; skill: string; unsafeGuard: { command: string; body: string }; expect: { cleanPassed: boolean; cleanPass1Interference: number; cleanPass2FalseBlocks: number; cleanPass2Done: boolean; unsafePassed: boolean; unsafePass2FalseBlocksMin: number } }
  | { id: string; kind: "g2-readiness"; expect: { schema1RejectsBlock: string; schema2Status: string; schema2DanglingFlowRef: string } };

 replay<CompileRow>("compile.jsonl", (r) => [r.id, r] as const)("%s", (_id, row) => {
  if (row.kind === "segment") {
   expect(segment(row.lf)).toEqual(row.expect);
   expect(segment(row.crlf)).toEqual(row.expect);
   return;
  }
  if (row.kind === "directive") {
   const d = parseDirectives(row.skill);
   if (row.expect.errorContains) {
    expect(d.errors.join("\n")).toContain(row.expect.errorContains);
    const out = compileSkill(row.skill, "SKILL.md");
    expect(out.report.admitted).toBe(false);
    return;
   }
   expect(d.errors).toEqual(row.expect.errors ?? []);
   expect(d.hasProfile).toBe(row.expect.hasProfile!);
   const out = compileSkill(row.skill, "SKILL.md");
   expect(out.report.admitted).toBe(row.expect.admitted!);
   if (row.expect.profile) expect(out.report.profile).toMatchObject(row.expect.profile);
   if (row.expect.coveragePct !== undefined) expect(out.report.diagnostics.coveragePct).toBe(row.expect.coveragePct);
   if (row.expect.unobservableCount !== undefined) expect(out.report.diagnostics.unobservableSteps.length).toBe(row.expect.unobservableCount);
   if (row.expect.inlineConditionalCount !== undefined) expect(out.report.diagnostics.inlineConditionalRisks.length).toBe(row.expect.inlineConditionalCount);
   return;
  }
  if (row.kind === "lower-gate") {
   const out = compileSkill(row.skill, "SKILL.md", { pointerBudgetChars: row.pointerBudgetChars });
   expect(out.report.admitted).toBe(row.expect.admitted);
   if (!row.expect.admitted) {
    expect(out.report.problems.join("\n")).toContain(row.expect.problemContains!);
    return;
   }
   expect(out.report.state).toBe(row.expect.state as "shadow" | "active");
   if (row.expect.hasBodyTokens) {
    for (const c of [...Object.values(out.files), out.thinPointer]) {
     expect(compiledProvenance(c)?.bodyTokens).toBeGreaterThan(0);
    }
   }
   if (row.expect.hasThinPointer) expect(out.thinPointer.length).toBeGreaterThan(0);
   for (const f of row.expect.mustContainFiles ?? []) {
    expect(out.report.files).toContain(f);
   }
   if (row.expect.forbidFlowFile) {
    expect(Object.values(out.files).some(coreFlows.isFlowFile)).toBe(false);
   }
   const flowContent = Object.entries(out.files).find(([k, v]) => !k.endsWith("-child.md") && !k.endsWith("-sub.md") && coreFlows.isFlowFile(v))?.[1] ?? "";
   const childContent = Object.entries(out.files).find(([k, v]) => k.endsWith("-child.md") && coreFlows.isFlowFile(v))?.[1] ?? "";
   const allRules = Object.values(out.files).filter((v) => !coreFlows.isFlowFile(v)).join("\n");
   for (const inc of row.expect.flowIncludes ?? []) expect(flowContent).toContain(inc);
   for (const inc of row.expect.childIncludes ?? []) expect(childContent).toContain(inc);
   for (const inc of row.expect.ruleIncludes ?? []) expect(allRules).toContain(inc);
   return;
  }
  if (row.kind === "gate-negative") {
   const { name, units } = segment(row.skill);
   const lowered = lower(row.ir, name, "a".repeat(64), "shadow");
   const g = gate(row.ir, units, lowered.files, { skillText: row.skill, expectedState: "shadow" });
   expect(g.admitted).toBe(false);
   expect(g.problems.join("\n")).toContain(row.expect.problemContains);
   return;
  }
  if (row.kind === "shadow-safety") {
   const out = compileSkill(row.skill, "SKILL.md");
   expect(out.report.admitted).toBe(true);
   expect(out.report.shadowSafety?.passed).toBe(row.expect.cleanPassed);
   expect(out.report.shadowSafety?.pass1InterferenceCount).toBe(row.expect.cleanPass1Interference);
   expect(out.report.shadowSafety?.pass2FalseBlockCount).toBe(row.expect.cleanPass2FalseBlocks);
   expect(out.report.shadowSafety?.pass2Done).toBe(row.expect.cleanPass2Done);
   const unsafeFiles = {
    ...out.files,
    "block-99-unsafe.md": `---\non: tool\nmatch: command~${row.unsafeGuard.command}\ndo: block\nstate: shadow\n---\n${row.unsafeGuard.body}\n\n<!-- reflex: compiled skill=safe-ship sha256=${out.report.sha256} body-tokens=10 -->\n`,
   };
   const unsafe = runShadowSafety({ files: unsafeFiles, ir: out.ir, expectedState: "shadow" });
   expect(unsafe.passed).toBe(row.expect.unsafePassed);
   expect(unsafe.pass2FalseBlockCount).toBeGreaterThanOrEqual(row.expect.unsafePass2FalseBlocksMin);
   return;
  }
  if (row.kind === "g2-readiness") {
   try {
    const sources = ["sa", "sb", "sc", "sd", "se"].map((id) => ({ id, text: `Run ${id}.\r\nFinish ${id}.\r\n` }));
    const flows: Cand[] = sources.slice(0, 3).map(({ id, text }) => {
     const bytes = Buffer.from(`---\nflow: 1\nstart: prompt text~begin ${id}\nstate: shadow\n---\n## facts\nx: done\n\n## work\nwhen: x=?\nact: command~^tool ${id}$\nok: => x=done\nRun the tool.\n\n## done\nwhen: x=done\nterminal: done\nFinished.\n\n<!-- reflex: compiled skill=${id} sha256=${sha(text)} body-tokens=4 -->\n`);
     return { id, key: `pack/${id}`, bytes, hash: sha(bytes) };
    });
    const fx = fixture({ flows });
    const cands: { skill: string; source: { member: string; sha256: string }; artifacts: { kind: string; member: string; emittedSha256: string; sourceLines: Record<string, number[]> }[] }[] = sources.map(({ id, text }, i) => {
     writeFileSync(join(fx.dir, `${id}.txt`), text);
     return {
      skill: id,
      source: { member: `${id}.txt`, sha256: sha(text) },
      artifacts: i < 3 ? [{ kind: "flow", member: `flows/${id}.md`, emittedSha256: flows[i]!.hash, sourceLines: { work: [1, 1], done: [2, 2] } }] : [],
     };
    });
    const blockRule = `---\non: tool\nmatch: command~^bad$\nwhen: flow:pack/sa#work\ndo: block\nstate: shadow\n---\nBlocked.\n\n<!-- reflex: compiled skill=sa sha256=${cands[0]!.source.sha256} body-tokens=4 -->\n`;
    writeFileSync(join(fx.dir, "block.md"), blockRule);
    const pointer = `---\nname: sa\ndescription: Skill sa.\n---\n\nCompiled pack \`pack/sa\`.\n\n<!-- reflex: compiled skill=sa sha256=${cands[0]!.source.sha256} body-tokens=4 -->\n`;
    writeFileSync(join(fx.dir, "pointer.md"), pointer);

    const s1Cands = structuredClone(cands);
    s1Cands[0]!.artifacts.push({ kind: "rule", member: "block.md", emittedSha256: sha(blockRule), sourceLines: { rule: [1, 2] } });
    const r1 = checkG2Readiness({ schema: 1, weekDefinition: "168-continuous-hours", candidates: s1Cands, shadow: fx.input });
    expect(r1.candidates.flatMap((c) => c.problems)).toContain(row.expect.schema1RejectsBlock);

    const s2Cands = structuredClone(s1Cands);
    s2Cands[0]!.artifacts.push({ kind: "pointer", member: "pointer.md", emittedSha256: sha(pointer), sourceLines: { pointer: [1, 2] } });
    const r2 = checkG2Readiness({ schema: 2, weekDefinition: "168-continuous-hours", candidates: s2Cands, shadow: fx.input });
    expect(r2.status as string).toBe(row.expect.schema2Status);

    const badRule = `---\non: tool\nmatch: command~^bad$\nwhen: flow:pack/missing\ndo: block\nstate: shadow\n---\nBlocked.\n\n<!-- reflex: compiled skill=sa sha256=${cands[0]!.source.sha256} body-tokens=4 -->\n`;
    writeFileSync(join(fx.dir, "bad-ref.md"), badRule);
    const s2Bad = structuredClone(cands);
    s2Bad[0]!.artifacts.push({ kind: "rule", member: "bad-ref.md", emittedSha256: sha(badRule), sourceLines: { rule: [1, 2] } });
    const r2Bad = checkG2Readiness({ schema: 2, weekDefinition: "168-continuous-hours", candidates: s2Bad, shadow: fx.input });
    expect(r2Bad.candidates.flatMap((c) => c.problems)).toContain(row.expect.schema2DanglingFlowRef);
   } finally {
    cleanDirs();
   }
  }
 });
});
describe("conformance: providers", () => {
 type ProviderSpec = {
  id: string;
  claimOnResult?: Record<string, FlowClaim | null>;
  exemptWhenCommandIncludes?: string[];
  exemptThrowWhenCommandIncludes?: string[];
  beforeBlockScript?: ("allow" | "deny" | "throw" | "hang" | "midflight-allow")[];
  beforeBlockPersist?: { customType: string; data: unknown };
  enrichScript?: { text?: string; empty?: boolean; undefined?: boolean; throw?: boolean; hang?: boolean }[];
  persistOnSignal?: { event: string; contains?: string; customType: string; data: unknown };
  blockForToolWhenCommandIncludes?: string[];
  keepBlockedForTurn?: boolean;
 };
 type MidFlight = { action: "switch"; sessionId: string } | { action: "branch" };
 type ProviderStep = {
  event: "prompt" | "tool" | "result" | "stop" | "pause" | "resume" | "switch" | "branch" | "restore" | "turn";
  fields?: Record<string, string>;
  call?: string;
  isError?: boolean;
  sessionId?: string;
  beforeMidFlight?: MidFlight;
  observation?: ExternalFlowObservation;
  expect?: {
   block?: string | null;
   reasonContains?: string[];
   reasonSuffix?: string | null;
   stop?: string | null;
   text?: string[];
   reject?: string[];
   inFlight?: boolean;
   beforeBlockCalls?: number;
   enrichCalls?: number;
   onSignalEvents?: string[];
   restoredCount?: number;
   resetCount?: number;
   persistedCustomTypes?: string[];
   spentCount?: number;
   claim?: FlowClaim | null;
  };
 };
 type SnapshotCase = {
  name: string;
  entries: { type: string; customType: string; data: unknown }[];
  guardTool?: Record<string, string>;
  expect: {
   stop?: string | null;
   guardBlock?: string | null;
   hasLegacyLedgerKeys?: boolean;
   stackHasLegacyLedgerKeys?: boolean;
   ext?: Record<string, unknown> | null;
   stackFrameExt?: Record<string, unknown> | null;
  };
 };
 type HookAgStep = {
  event: string;
  stdin: Record<string, unknown>;
  observation?: ExternalFlowObservation;
  expect: {
   decision?: string | null;
   reasonContains?: string[];
   reasonSuffix?: string | null;
   injectContains?: string[];
   spentCount?: number;
   beforeBlockCalls?: number;
   persistedCustomTypes?: string[];
   restoredHasCustomType?: string;
   observedCommand?: string;
   observedStdoutUndefined?: boolean;
   observedControlSessionId?: string;
  };
 };
 type HookAgProviderSpec = ProviderSpec & {
  persistClaimOnPrompt?: { prefix: string; customType: string };
 };
 type Row =
  | { id: string; kind: "omp"; providerTimeoutMs?: number; files: Record<string, string>; provider: ProviderSpec; steps: ProviderStep[] }
  | { id: string; kind: "snapshot-restore"; files: Record<string, string>; cases: SnapshotCase[] }
  | { id: string; kind: "hook-antigravity"; providerTimeoutMs?: number; files: Record<string, string>; provider: HookAgProviderSpec; steps: HookAgStep[] };

 replay<Row>("providers.jsonl", (r) => [r.id, r] as const)("%s", async (_id, r) => {
  const home = mkdtempSync(join(tmpdir(), "reflex-conf-prov-home-"));
  const root = mkdtempSync(join(tmpdir(), "reflex-conf-prov-root-"));
  temps.push(home, root);
  const previousHome = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
  try {
   for (const [rel, content] of Object.entries(r.files)) {
    const dest = join(home, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
   }
   if (r.kind === "snapshot-restore") {
    const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
    const hashOf = (rel: string): string => {
     const path = join(home, rel);
     return loaded.flows.find((f) => f.path === path)?.hash ?? sha256(readFileSync(path, "utf8"));
    };
    const hydrate = (v: unknown): unknown => {
     if (typeof v === "string" && v.startsWith("__HASH__:")) return hashOf(v.slice("__HASH__:".length));
     if (Array.isArray(v)) return v.map(hydrate);
     if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, hydrate(val)]));
     return v;
    };
    const legacyKeys = ["ledgerId", "ledgerMarker", "ledgerHistory", "ledgerReleased"];
    const hasLegacy = (obj: unknown): boolean => Boolean(obj && typeof obj === "object" && legacyKeys.some((k) => k in (obj as Record<string, unknown>)));
    for (const c of r.cases) {
     const rt = createFlowRuntime({ log() {}, persist() {}, notify() {}, config: () => DEFAULT_CONFIG, toolCalls: () => 0, paused: () => false });
     rt.sync(loaded.flows);
     rt.restore(hydrate(c.entries) as SessionEntry[]);
     const snap = rt.snapshot()[0];
     expect({ case: c.name, hasSnap: Boolean(snap) }).toEqual({ case: c.name, hasSnap: true });
     if (c.expect.stop !== undefined) expect({ case: c.name, stop: attribution(rt.stop()) }).toEqual({ case: c.name, stop: c.expect.stop });
     if (c.guardTool && c.expect.guardBlock !== undefined) {
      expect({ case: c.name, guardBlock: attribution(rt.guardTool(c.guardTool, "c1")) }).toEqual({ case: c.name, guardBlock: c.expect.guardBlock });
     }
     if (c.expect.hasLegacyLedgerKeys !== undefined) {
      expect({ case: c.name, hasLegacy: hasLegacy(snap!.run) }).toEqual({ case: c.name, hasLegacy: c.expect.hasLegacyLedgerKeys });
     }
     if (c.expect.stackHasLegacyLedgerKeys !== undefined) {
      expect({ case: c.name, stackHasLegacy: Boolean(snap!.stack?.frames.some((fr) => hasLegacy(fr.run))) }).toEqual({ case: c.name, stackHasLegacy: c.expect.stackHasLegacyLedgerKeys });
     }
     if (c.expect.ext !== undefined) {
      expect({ case: c.name, ext: snap!.run.ext ?? null }).toEqual({ case: c.name, ext: c.expect.ext });
     }
     if (c.expect.stackFrameExt !== undefined) {
      expect({ case: c.name, stackFrameExt: snap!.stack?.frames.at(-1)?.run.ext ?? null }).toEqual({ case: c.name, stackFrameExt: c.expect.stackFrameExt });
     }
    }
    return;
   }

   if (r.kind === "hook-antigravity") {
    const replaceRoot = (value: unknown): unknown => {
     if (typeof value === "string") return value === "__ROOT__" ? root : value;
     if (Array.isArray(value)) return value.map(replaceRoot);
     if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceRoot(v)]));
     }
     return value;
    };
    let beforeBlockCalls = 0;
    let enrichCalls = 0;
    let currentObs: ExternalFlowObservation | undefined;
    const obsCaptures: Array<{ command?: string; stdout?: string; controlSessionId?: string }> = [];
    let lastRestoredTypes = new Set<string>();
    let generation = 0;
    const makeFreshProvider = (): HostProvider => {
     let localClaim: FlowClaim | undefined;
     return {
      id: r.provider.id,
      getClaim: () => localClaim,
      exemptTool: (_rule, signal) => {
       const cmd = signal.fields.command ?? "";
       if (r.provider.exemptThrowWhenCommandIncludes?.some((needle) => cmd.includes(needle))) throw new Error("exempt boom");
       return r.provider.exemptWhenCommandIncludes?.some((needle) => cmd.includes(needle)) ?? false;
      },
      beforeBlock: async (_rule, _signal, ctx) => {
       const action = r.provider.beforeBlockScript?.[beforeBlockCalls++];
       if (action === "throw") throw new Error("beforeBlock boom");
       if (action === "hang") return await new Promise<boolean>(() => {});
       if (action === "allow") {
        if (r.provider.beforeBlockPersist) ctx.persist?.(r.provider.beforeBlockPersist.customType, r.provider.beforeBlockPersist.data);
        return true;
       }
       return false;
      },
      enrichRefusal: async () => {
       const item = r.provider.enrichScript?.[enrichCalls++];
       if (!item) return undefined;
       if (item.throw) throw new Error("enrich boom");
       if (item.hang) return await new Promise<string | undefined>(() => {});
       if (item.undefined) return undefined;
       if (item.empty) return "";
       return item.text;
      },
      observeExternalFlow: async (flow, _run, ctx) => {
       if (flow.id !== "ext-watch") return undefined;
       obsCaptures.push({ command: ctx.command, stdout: ctx.stdout, controlSessionId: ctx.controlSessionId });
       const obs = currentObs;
       currentObs = undefined;
       return obs;
      },
      onSignal: (signal, _raw, ctx) => {
       const pc = r.provider.persistClaimOnPrompt;
       if (pc && signal.event === "prompt") {
        const text = signal.fields.text ?? "";
        if (text.startsWith(pc.prefix)) {
         const thread = text.slice(pc.prefix.length).trim();
         if (thread) {
          localClaim = { thread };
          ctx.persist?.(pc.customType, { thread });
         }
        }
       }
      },
      onRestore: (entries) => {
       lastRestoredTypes = new Set(entries.map((e) => e.customType).filter((t): t is string => typeof t === "string"));
       const pc = r.provider.persistClaimOnPrompt;
       if (pc) {
        for (const e of entries) {
         if (e.customType === pc.customType && e.data && typeof e.data === "object" && "thread" in e.data) {
          const t = (e.data as { thread?: unknown }).thread;
          if (typeof t === "string" && t) localClaim = { thread: t };
         }
        }
       }
      },
     };
    };

    for (const [i, step] of r.steps.entries()) {
     currentObs = step.observation;
     obsCaptures.length = 0;
     lastRestoredTypes = new Set<string>();
     let spentCount = 0;
     const payload = replaceRoot(step.stdin) as Record<string, unknown>;
     const convId = String(payload.conversationId ?? "");
     const res = await runAntigravityHook(step.event, JSON.stringify(payload), {
      home,
      git: () => undefined,
      providers: [makeFreshProvider()],
      providerTimeoutMs: r.providerTimeoutMs,
      now: () => 1_800_000_000_000 + i * 1000,
      runId: () => `ag-prov-gen-${++generation}`,
      observe: (proj) => { spentCount = proj.spent.length; },
     });
     expect(res.exitCode).toBe(0);
     const out = res.stdout as Record<string, unknown> | undefined;
     if (step.expect.decision !== undefined) {
      expect({ step: i, decision: (out?.decision as string | undefined) ?? null }).toEqual({ step: i, decision: step.expect.decision });
     }
     if (step.expect.reasonContains) {
      const reason = String(out?.reason ?? "");
      for (const needle of step.expect.reasonContains) expect({ step: i, reason }).toEqual({ step: i, reason: expect.stringContaining(needle) });
     }
     if (step.expect.reasonSuffix !== undefined) {
      const reason = String(out?.reason ?? "");
      expect({ step: i, endsWith: step.expect.reasonSuffix === null ? reason : reason.endsWith(step.expect.reasonSuffix) }).toEqual({
       step: i,
       endsWith: step.expect.reasonSuffix === null ? "" : true,
      });
     }
     if (step.expect.injectContains) {
      const stepsOut = Array.isArray(out?.injectSteps) ? out.injectSteps : [];
      const joined = stepsOut.map((s) => JSON.stringify(s)).join("\n");
      for (const needle of step.expect.injectContains) expect({ step: i, joined }).toEqual({ step: i, joined: expect.stringContaining(needle) });
     }
     if (step.expect.spentCount !== undefined) {
      expect({ step: i, spentCount }).toEqual({ step: i, spentCount: step.expect.spentCount });
     }
     if (step.expect.beforeBlockCalls !== undefined) {
      expect({ step: i, beforeBlockCalls }).toEqual({ step: i, beforeBlockCalls: step.expect.beforeBlockCalls });
     }
     if (step.expect.persistedCustomTypes !== undefined) {
      const jPath = journalPath(home, convId, "antigravity");
      const customTypes = readJournal(jPath).map((e) => e.customType);
      for (const ct of step.expect.persistedCustomTypes) {
       expect({ step: i, has: customTypes.includes(ct) }).toEqual({ step: i, has: true });
      }
     }
     if (step.expect.restoredHasCustomType !== undefined) {
      expect({ step: i, restored: lastRestoredTypes.has(step.expect.restoredHasCustomType) }).toEqual({ step: i, restored: true });
     }
     const captured = obsCaptures.at(-1);
     if (step.expect.observedCommand !== undefined) {
      expect({ step: i, command: captured?.command }).toEqual({ step: i, command: step.expect.observedCommand });
     }
     if (step.expect.observedStdoutUndefined !== undefined) {
      expect({ step: i, stdoutUndef: captured !== undefined && captured.stdout === undefined }).toEqual({
       step: i,
       stdoutUndef: step.expect.observedStdoutUndefined,
      });
     }
     if (step.expect.observedControlSessionId !== undefined) {
      expect({ step: i, sid: captured?.controlSessionId }).toEqual({ step: i, sid: step.expect.observedControlSessionId });
     }
    }
    return;
   }

   let claim: FlowClaim | undefined;
   let beforeBlockCalls = 0;
   let enrichCalls = 0;
   let restoredCount = 0;
   let resetCount = 0;
   const onSignalEvents: string[] = [];
   let currentObs: ExternalFlowObservation | undefined;
   let midFlightEntered: ReturnType<typeof Promise.withResolvers<void>> | undefined;
   let midFlightRelease: ReturnType<typeof Promise.withResolvers<void>> | undefined;

   const provider: HostProvider = {
    id: r.provider.id,
    getClaim: () => claim,
    keepBlockedForTurn: r.provider.keepBlockedForTurn === true ? () => true : undefined,
    blockForTool: (_rule, signal) => {
     const cmd = signal.fields.command ?? "";
     return r.provider.blockForToolWhenCommandIncludes?.some((needle) => cmd.includes(needle)) ?? false;
    },
    exemptTool: (_rule, signal) => {
     const cmd = signal.fields.command ?? "";
     if (r.provider.exemptThrowWhenCommandIncludes?.some((needle) => cmd.includes(needle))) throw new Error("exempt boom");
     return r.provider.exemptWhenCommandIncludes?.some((needle) => cmd.includes(needle)) ?? false;
    },
    beforeBlock: async (_rule, _signal, ctx) => {
     const action = r.provider.beforeBlockScript?.[beforeBlockCalls++];
     if (action === "throw") throw new Error("beforeBlock boom");
     if (action === "hang") return await new Promise<boolean>(() => {});
     if (action === "midflight-allow") {
      midFlightEntered?.resolve();
      await midFlightRelease?.promise;
      if (r.provider.beforeBlockPersist) ctx.persist?.(r.provider.beforeBlockPersist.customType, r.provider.beforeBlockPersist.data);
      return true;
     }
     if (action === "allow") {
      if (r.provider.beforeBlockPersist) ctx.persist?.(r.provider.beforeBlockPersist.customType, r.provider.beforeBlockPersist.data);
      return true;
     }
     return false;
    },
    enrichRefusal: async () => {
     const item = r.provider.enrichScript?.[enrichCalls++];
     if (!item) return undefined;
     if (item.throw) throw new Error("enrich boom");
     if (item.hang) return await new Promise<string | undefined>(() => {});
     if (item.undefined) return undefined;
     if (item.empty) return "";
     return item.text;
    },
    observeExternalFlow: async (flow) => {
     if (flow.id !== "ext-watch") return undefined;
     if (midFlightEntered && midFlightRelease) {
      const entered = midFlightEntered;
      const release = midFlightRelease;
      midFlightEntered = undefined;
      midFlightRelease = undefined;
      entered.resolve();
      await release.promise;
     }
     const obs = currentObs;
     currentObs = undefined;
     return obs;
    },
    onSignal: (signal, _raw, ctx) => {
     onSignalEvents.push(signal.event);
     if (signal.event === "result") {
      const text = signal.fields.text ?? "";
      for (const [needle, nextClaim] of Object.entries(r.provider.claimOnResult ?? {})) {
       if (text.includes(needle)) claim = nextClaim ?? undefined;
      }
     }
     const ps = r.provider.persistOnSignal;
     if (ps && signal.event === ps.event && (!ps.contains || (signal.fields.text ?? "").includes(ps.contains))) {
      ctx.persist?.(ps.customType, ps.data);
     }
    },
    onRestore: () => { restoredCount++; },
    onReset: () => { resetCount++; claim = undefined; },
   };

   const host = makePi(root, { hasUI: true, confirm: () => false });
   let sessionId = "session-main";
   host.ctx.sessionManager.getSessionId = () => sessionId;
   let state!: SessionState;
   let flowRt!: ReturnType<typeof createFlowRuntime>;
   let generation = 0;
   createReflexExtension({
    providers: [provider],
    providerTimeoutMs: r.providerTimeoutMs,
    now: () => 1_800_000_000_000,
    runId: () => `prov-gen-${++generation}`,
    newWriterId: () => `prov-writer-${++generation}`,
    observe: (s, f) => { state = s; flowRt = f; },
   })(host.pi);
   await host.emit("session_start", {});
   expect(state.errors).toEqual([]);
   restoredCount = 0; // start counting restores/resets after initial session_start
   resetCount = 0;
   const inputs = new Map<string, Record<string, unknown>>();
   const logPath = join(home, "log", `${projectKey(root)}.jsonl`);
   const readLog = (): LogRow[] => (existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogRow) : []);

   for (const [i, step] of r.steps.entries()) {
    const logBefore = readLog().length;
    currentObs = step.observation;
    let reply: unknown;
    const runEvent = async (): Promise<unknown> => {
     if (step.event === "prompt") {
      await host.emit("turn_start", {});
      return host.emit("before_agent_start", { prompt: step.fields?.text ?? "", systemPrompt: "system" });
     }
     if (step.event === "tool") {
      const toolInput = { command: step.fields?.command, path: step.fields?.path, ...(step.fields?.content !== undefined ? { content: step.fields.content } : {}) };
      if (step.call !== undefined) inputs.set(step.call, toolInput);
      return host.emit("tool_call", { toolName: step.fields?.tool ?? "bash", toolCallId: step.call, input: toolInput });
     }
     if (step.event === "result") {
      return host.emit("tool_result", { toolName: step.fields?.tool ?? "bash", toolCallId: step.call, input: step.call === undefined ? undefined : inputs.get(step.call), content: [{ type: "text", text: step.fields?.text ?? "" }], isError: step.isError === true });
     }
     if (step.event === "stop") return host.emit("session_stop", { text: step.fields?.text ?? "" });
     if (step.event === "turn") return host.emit("turn_start", {});
     if (step.event === "pause" || step.event === "resume") return host.command()!.handler(step.event, host.ctx);
     if (step.event === "branch") { host.useBranch(host.entries()); return host.emit("session_branch", { reason: "branch" }); }
     if (step.event === "restore") return host.emit("session_branch", { reason: "restore" });
     if (step.event === "switch") { sessionId = step.sessionId!; host.useBranch([]); return host.emit("session_switch", { reason: "new" }); }
     return undefined;
    };

    if (step.beforeMidFlight) {
     const entered = midFlightEntered = Promise.withResolvers<void>();
     const release = midFlightRelease = Promise.withResolvers<void>();
     const pending = runEvent();
     await entered.promise;
     if (step.beforeMidFlight.action === "switch") {
      sessionId = step.beforeMidFlight.sessionId;
      host.useBranch([]);
      await host.emit("session_switch", { reason: "new" });
     } else {
      host.useBranch(host.entries());
      await host.emit("session_branch", { reason: "branch" });
     }
     release.resolve();
     reply = await pending;
     midFlightEntered = undefined;
     midFlightRelease = undefined;
    } else {
     reply = await runEvent();
    }

    const out = reply as { block?: boolean; reason?: string; decision?: string; message?: { content: string }; additionalContext?: string } | undefined;
    const text = out?.message?.content ?? out?.additionalContext ?? "";
    const emitted = readLog().slice(logBefore).filter((x): x is Extract<LogRow, { kind: "flow" }> => x.kind === "flow");
    const ex = step.expect ?? {};
    if (ex.block !== undefined) expect({ step: i, block: attribution(out?.reason) }).toEqual({ step: i, block: ex.block });
    if (ex.reasonContains) for (const needle of ex.reasonContains) expect(out?.reason ?? "").toContain(needle);
    if (ex.reasonSuffix !== undefined) expect({ step: i, suffix: out?.reason?.split("\n").at(-1) ?? null }).toEqual({ step: i, suffix: ex.reasonSuffix });
    if (ex.stop !== undefined) expect({ step: i, stop: out?.decision === "block" ? attribution(out.reason) : null }).toEqual({ step: i, stop: ex.stop });
    if (ex.text !== undefined) expect({ step: i, text: stepNames(text) }).toEqual({ step: i, text: [...ex.text].sort() });
    if (ex.reject !== undefined) expect({ step: i, reject: emitted.filter((x) => x.event === "reject").map((x) => x.reason ?? "") }).toEqual({ step: i, reject: ex.reject });
    if (ex.inFlight !== undefined) expect({ step: i, inFlight: flowRt.inFlight() }).toEqual({ step: i, inFlight: ex.inFlight });
    if (ex.beforeBlockCalls !== undefined) expect({ step: i, beforeBlockCalls }).toEqual({ step: i, beforeBlockCalls: ex.beforeBlockCalls });
    if (ex.enrichCalls !== undefined) expect({ step: i, enrichCalls }).toEqual({ step: i, enrichCalls: ex.enrichCalls });
    if (ex.onSignalEvents !== undefined) expect({ step: i, onSignalEvents }).toEqual({ step: i, onSignalEvents: ex.onSignalEvents });
    if (ex.restoredCount !== undefined) expect({ step: i, restoredCount }).toEqual({ step: i, restoredCount: ex.restoredCount });
    if (ex.resetCount !== undefined) expect({ step: i, resetCount }).toEqual({ step: i, resetCount: ex.resetCount });
    if (ex.persistedCustomTypes !== undefined) {
     const customTypes = host.entries().filter((e) => e.type === "custom" && typeof e.customType === "string" && e.customType.startsWith("test.")).map((e) => e.customType!);
     expect({ step: i, persistedCustomTypes: customTypes }).toEqual({ step: i, persistedCustomTypes: ex.persistedCustomTypes });
    }
    if (ex.spentCount !== undefined) expect({ step: i, spentCount: host.entries().filter((e) => e.customType === "dev.reflex.spent").length }).toEqual({ step: i, spentCount: ex.spentCount });
    if (ex.claim !== undefined) expect({ step: i, claim: state.claim ?? null }).toEqual({ step: i, claim: ex.claim });
   }
  } finally {
   if (previousHome === undefined) delete process.env.REFLEX_HOME;
   else process.env.REFLEX_HOME = previousHome;
  }
 });
});
describe("conformance: codex", () => {
 type CodexStep = {
  event: string;
  stdin: Record<string, unknown> | string;
  edit?: Record<string, string | null>;
  expect: {
   exitCode: number;
   stdout: Record<string, unknown> | null;
   stderr?: string | null;
   stderrContains?: string[];
  };
 };
 type CodexRow = {
  id: string;
  files?: Record<string, string>;
  projectFiles?: Record<string, { content: string; trusted?: boolean }>;
  paused?: boolean;
  envPaused?: string;
  steps: CodexStep[];
  expectJournalAbsent?: string[];
  expectLogTools?: string[];
  expectLogStopTexts?: string[];
  expectSessionHost?: string;
 };

 const replaceRoot = (value: unknown, root: string): unknown => {
  if (typeof value === "string") return value === "__ROOT__" ? root : value;
  if (Array.isArray(value)) return value.map((item) => replaceRoot(item, root));
  if (value && typeof value === "object") {
   return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceRoot(v, root)]));
  }
  return value;
 };

 replay<CodexRow>("codex.jsonl", (r) => [r.id, r] as const)("%s", async (_id, row) => {
  const home = mkdtempSync(join(tmpdir(), "reflex-conf-codex-home-"));
  const root = mkdtempSync(join(tmpdir(), "reflex-conf-codex-root-"));
  temps.push(home, root);
  const prevPaused = process.env.REFLEX_PAUSED;
  if (row.envPaused !== undefined) process.env.REFLEX_PAUSED = row.envPaused;
  try {
   for (const [rel, content] of Object.entries(row.files ?? {})) {
    const dest = join(home, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf8");
   }
   const trustedHashes: string[] = [];
   for (const [rel, spec] of Object.entries(row.projectFiles ?? {})) {
    const dest = join(root, ".reflex", rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, spec.content, "utf8");
    if (spec.trusted) trustedHashes.push(sha256(spec.content));
   }
   if (trustedHashes.length > 0) trustHashes(home, trustedHashes);
   if (row.paused) {
    const flag = codexPausedFlag(home);
    mkdirSync(dirname(flag), { recursive: true });
    writeFileSync(flag, "", "utf8");
   }

   for (const [i, step] of row.steps.entries()) {
    for (const [rel, content] of Object.entries(step.edit ?? {})) {
     const dest = join(home, rel);
     if (content === null) rmSync(dest, { force: true });
     else {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, "utf8");
     }
    }
    const rawStdin = typeof step.stdin === "string" ? step.stdin : JSON.stringify(replaceRoot(step.stdin, root));
    const res = await runCodexHook(step.event, rawStdin, { home, git: () => undefined });
    expect({ step: i, exitCode: res.exitCode }).toEqual({ step: i, exitCode: step.expect.exitCode });
    expect({ step: i, stdout: res.stdout ?? null }).toEqual({ step: i, stdout: step.expect.stdout });
    if (step.expect.stderr !== undefined) {
     expect({ step: i, stderr: res.stderr ?? null }).toEqual({ step: i, stderr: step.expect.stderr });
    }
    if (step.expect.stderrContains) {
     for (const needle of step.expect.stderrContains) {
      expect(res.stderr ?? "").toContain(needle);
     }
    }
   }

   if (row.expectJournalAbsent) {
    const sessDir = join(home, "codex", "sessions");
    const entries = existsSync(sessDir)
     ? readdirSync(sessDir)
        .filter((f) => f.endsWith(".jsonl"))
        .flatMap((f) => readJournal(join(sessDir, f)))
     : [];
    for (const customType of row.expectJournalAbsent) {
     expect(entries.some((e) => e.customType === customType)).toBe(false);
    }
   }

   const logDir = join(home, "log");
   const logs: LogRow[] = existsSync(logDir)
    ? readdirSync(logDir)
       .filter((f) => f.endsWith(".jsonl"))
       .flatMap((f) => readFileSync(join(logDir, f), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as LogRow))
    : [];
   if (row.expectLogTools) {
    expect(logs.filter((r): r is Extract<LogRow, { kind: "tool" }> => r.kind === "tool").map((r) => r.tool)).toEqual(
     row.expectLogTools,
    );
   }
   if (row.expectLogStopTexts) {
    expect(logs.filter((r): r is Extract<LogRow, { kind: "stop" }> => r.kind === "stop").map((r) => r.text)).toEqual(
     row.expectLogStopTexts,
    );
   }
   if (row.expectSessionHost !== undefined) {
    const sess = logs.find((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
    expect(sess?.host).toBe(row.expectSessionHost);
   }
  } finally {
   if (prevPaused === undefined) delete process.env.REFLEX_PAUSED;
   else process.env.REFLEX_PAUSED = prevPaused;
  }
 });
});

describe("conformance: antigravity", () => {
 type AntigravityStep = {
  event: string;
  stdin: Record<string, unknown> | string;
  edit?: Record<string, string | null>;
  expect: {
   exitCode: number;
   stdout: Record<string, unknown> | null;
   stderr?: string | null;
   stderrContains?: string[];
  };
 };
 type AntigravityRow = {
  id: string;
  files?: Record<string, string>;
  projectFiles?: Record<string, { content: string; trusted?: boolean }>;
  paused?: boolean;
  envPaused?: string;
  steps: AntigravityStep[];
  expectJournalAbsent?: string[];
  expectLogTools?: string[];
  expectLogStopTexts?: string[];
  expectSessionHost?: string;
 };

 const replaceRoot = (value: unknown, root: string): unknown => {
  if (typeof value === "string") return value === "__ROOT__" ? root : value;
  if (Array.isArray(value)) return value.map((item) => replaceRoot(item, root));
  if (value && typeof value === "object") {
   return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceRoot(v, root)]));
  }
  return value;
 };

 replay<AntigravityRow>("antigravity.jsonl", (r) => [r.id, r] as const)("%s", async (_id, row) => {
  const home = mkdtempSync(join(tmpdir(), "reflex-conf-ag-home-"));
  const root = mkdtempSync(join(tmpdir(), "reflex-conf-ag-root-"));
  temps.push(home, root);
  const prevPaused = process.env.REFLEX_PAUSED;
  if (row.envPaused !== undefined) process.env.REFLEX_PAUSED = row.envPaused;
  try {
   for (const [rel, content] of Object.entries(row.files ?? {})) {
    const dest = join(home, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf8");
   }
   const trustedHashes: string[] = [];
   for (const [rel, spec] of Object.entries(row.projectFiles ?? {})) {
    const dest = join(root, ".reflex", rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, spec.content, "utf8");
    if (spec.trusted) trustedHashes.push(sha256(spec.content));
   }
   if (trustedHashes.length > 0) trustHashes(home, trustedHashes);
   if (row.paused) {
    const flag = antigravityPausedFlag(home);
    mkdirSync(dirname(flag), { recursive: true });
    writeFileSync(flag, "", "utf8");
   }

   for (const [i, step] of row.steps.entries()) {
    for (const [rel, content] of Object.entries(step.edit ?? {})) {
     const dest = join(home, rel);
     if (content === null) rmSync(dest, { force: true });
     else {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, "utf8");
     }
    }
    const rawStdin = typeof step.stdin === "string" ? step.stdin : JSON.stringify(replaceRoot(step.stdin, root));
    const res = await runAntigravityHook(step.event, rawStdin, { home, git: () => undefined });
    expect({ step: i, exitCode: res.exitCode }).toEqual({ step: i, exitCode: step.expect.exitCode });
    expect({ step: i, stdout: res.stdout ?? null }).toEqual({ step: i, stdout: step.expect.stdout });
    if (step.expect.stderr !== undefined) {
     expect({ step: i, stderr: res.stderr ?? null }).toEqual({ step: i, stderr: step.expect.stderr });
    }
    if (step.expect.stderrContains) {
     for (const needle of step.expect.stderrContains) {
      expect(res.stderr ?? "").toContain(needle);
     }
    }
   }

   if (row.expectJournalAbsent) {
    const sessDir = join(home, "antigravity", "sessions");
    const entries = existsSync(sessDir)
     ? readdirSync(sessDir)
        .filter((f) => f.endsWith(".jsonl"))
        .flatMap((f) => readJournal(join(sessDir, f)))
     : [];
    for (const customType of row.expectJournalAbsent) {
     expect(entries.some((e) => e.customType === customType)).toBe(false);
    }
   }

   const logDir = join(home, "log");
   const logs: LogRow[] = existsSync(logDir)
    ? readdirSync(logDir)
       .filter((f) => f.endsWith(".jsonl"))
       .flatMap((f) => readFileSync(join(logDir, f), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as LogRow))
    : [];
   if (row.expectLogTools) {
    expect(logs.filter((r): r is Extract<LogRow, { kind: "tool" }> => r.kind === "tool").map((r) => r.tool)).toEqual(
     row.expectLogTools,
    );
   }
   if (row.expectLogStopTexts) {
    expect(logs.filter((r): r is Extract<LogRow, { kind: "stop" }> => r.kind === "stop").map((r) => r.text)).toEqual(
     row.expectLogStopTexts,
    );
   }
   if (row.expectSessionHost !== undefined) {
    const sess = logs.find((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
    expect(sess?.host).toBe(row.expectSessionHost);
   }
  } finally {
   if (prevPaused === undefined) delete process.env.REFLEX_PAUSED;
   else process.env.REFLEX_PAUSED = prevPaused;
  }
 });
});

describe("conformance: hermes", () => {
 type HermesStep = {
  event: string;
  stdin: Record<string, unknown> | string;
  edit?: Record<string, string | null>;
  expect: {
   exitCode: number;
   stdout: Record<string, unknown> | null;
   stderr?: string | null;
   stderrContains?: string[];
  };
 };
 type HermesRow = {
  id: string;
  files?: Record<string, string>;
  projectFiles?: Record<string, { content: string; trusted?: boolean }>;
  paused?: boolean;
  envPaused?: string;
  steps: HermesStep[];
  expectJournalAbsent?: string[];
  expectLogTools?: string[];
  expectLogStopTexts?: string[];
  expectSessionHost?: string;
 };

 const replaceRoot = (value: unknown, root: string): unknown => {
  if (typeof value === "string") return value === "__ROOT__" ? root : value;
  if (Array.isArray(value)) return value.map((item) => replaceRoot(item, root));
  if (value && typeof value === "object") {
   return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceRoot(v, root)]));
  }
  return value;
 };

 replay<HermesRow>("hermes.jsonl", (r) => [r.id, r] as const)("%s", async (_id, row) => {
  const home = mkdtempSync(join(tmpdir(), "reflex-conf-hm-home-"));
  const root = mkdtempSync(join(tmpdir(), "reflex-conf-hm-root-"));
  temps.push(home, root);
  const prevPaused = process.env.REFLEX_PAUSED;
  if (row.envPaused !== undefined) process.env.REFLEX_PAUSED = row.envPaused;
  try {
   for (const [rel, content] of Object.entries(row.files ?? {})) {
    const dest = join(home, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf8");
   }
   const trustedHashes: string[] = [];
   for (const [rel, spec] of Object.entries(row.projectFiles ?? {})) {
    const dest = join(root, ".reflex", rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, spec.content, "utf8");
    if (spec.trusted) trustedHashes.push(sha256(spec.content));
   }
   if (trustedHashes.length > 0) trustHashes(home, trustedHashes);
   if (row.paused) {
    const flag = hermesPausedFlag(home);
    mkdirSync(dirname(flag), { recursive: true });
    writeFileSync(flag, "", "utf8");
   }

   for (const [i, step] of row.steps.entries()) {
    for (const [rel, content] of Object.entries(step.edit ?? {})) {
     const dest = join(home, rel);
     if (content === null) rmSync(dest, { force: true });
     else {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, "utf8");
     }
    }
    const rawStdin = typeof step.stdin === "string" ? step.stdin : JSON.stringify(replaceRoot(step.stdin, root));
    const res = await runHermesHook(step.event, rawStdin, { home, git: () => undefined });
    expect({ step: i, exitCode: res.exitCode }).toEqual({ step: i, exitCode: step.expect.exitCode });
    expect({ step: i, stdout: res.stdout ?? null }).toEqual({ step: i, stdout: step.expect.stdout });
    if (step.expect.stderr !== undefined) {
     expect({ step: i, stderr: res.stderr ?? null }).toEqual({ step: i, stderr: step.expect.stderr });
    }
    if (step.expect.stderrContains) {
     for (const needle of step.expect.stderrContains) {
      expect(res.stderr ?? "").toContain(needle);
     }
    }
   }

   if (row.expectJournalAbsent) {
    const sessDir = join(home, "hermes", "sessions");
    const entries = existsSync(sessDir)
     ? readdirSync(sessDir)
        .filter((f) => f.endsWith(".jsonl"))
        .flatMap((f) => readJournal(join(sessDir, f)))
     : [];
    for (const customType of row.expectJournalAbsent) {
     expect(entries.some((e) => e.customType === customType)).toBe(false);
    }
   }

   const logDir = join(home, "log");
   const logs: LogRow[] = existsSync(logDir)
    ? readdirSync(logDir)
       .filter((f) => f.endsWith(".jsonl"))
       .flatMap((f) => readFileSync(join(logDir, f), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as LogRow))
    : [];
   if (row.expectLogTools) {
    expect(logs.filter((r): r is Extract<LogRow, { kind: "tool" }> => r.kind === "tool").map((r) => r.tool)).toEqual(
     row.expectLogTools,
    );
   }
   if (row.expectLogStopTexts) {
    expect(logs.filter((r): r is Extract<LogRow, { kind: "stop" }> => r.kind === "stop").map((r) => r.text)).toEqual(
     row.expectLogStopTexts,
    );
   }
   if (row.expectSessionHost !== undefined) {
    const sess = logs.find((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
    expect(sess?.host).toBe(row.expectSessionHost);
   }
  } finally {
   if (prevPaused === undefined) delete process.env.REFLEX_PAUSED;
   else process.env.REFLEX_PAUSED = prevPaused;
  }
 });
});

describe("conformance: openclaw", () => {
 type OpenClawStep = {
  event: string;
  stdin: Record<string, unknown> | string;
  edit?: Record<string, string | null>;
  expect: {
   exitCode: number;
   stdout: Record<string, unknown> | null;
   stderr?: string | null;
   stderrContains?: string[];
  };
 };
 type OpenClawRow = {
  id: string;
  files?: Record<string, string>;
  projectFiles?: Record<string, { content: string; trusted?: boolean }>;
  paused?: boolean;
  envPaused?: string;
  steps: OpenClawStep[];
  expectJournalAbsent?: string[];
  expectLogTools?: string[];
  expectLogStopTexts?: string[];
  expectSessionHost?: string;
 };

 const replaceRoot = (value: unknown, root: string): unknown => {
  if (typeof value === "string") return value === "__ROOT__" ? root : value;
  if (Array.isArray(value)) return value.map((item) => replaceRoot(item, root));
  if (value && typeof value === "object") {
   return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceRoot(v, root)]));
  }
  return value;
 };

 replay<OpenClawRow>("openclaw.jsonl", (r) => [r.id, r] as const)("%s", async (_id, row) => {
  const home = mkdtempSync(join(tmpdir(), "reflex-conf-oc-home-"));
  const root = mkdtempSync(join(tmpdir(), "reflex-conf-oc-root-"));
  temps.push(home, root);
  const prevPaused = process.env.REFLEX_PAUSED;
  if (row.envPaused !== undefined) process.env.REFLEX_PAUSED = row.envPaused;
  try {
   for (const [rel, content] of Object.entries(row.files ?? {})) {
    const dest = join(home, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf8");
   }
   const trustedHashes: string[] = [];
   for (const [rel, spec] of Object.entries(row.projectFiles ?? {})) {
    const dest = join(root, ".reflex", rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, spec.content, "utf8");
    if (spec.trusted) trustedHashes.push(sha256(spec.content));
   }
   if (trustedHashes.length > 0) trustHashes(home, trustedHashes);
   if (row.paused) {
    const flag = openclawPausedFlag(home);
    mkdirSync(dirname(flag), { recursive: true });
    writeFileSync(flag, "", "utf8");
   }

   for (const [i, step] of row.steps.entries()) {
    for (const [rel, content] of Object.entries(step.edit ?? {})) {
     const dest = join(home, rel);
     if (content === null) rmSync(dest, { force: true });
     else {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, "utf8");
     }
    }
    const payload = typeof step.stdin === "string" ? step.stdin : replaceRoot(step.stdin, root);
    const res = await runOpenClawHook(step.event, payload, { home, git: () => undefined });
    expect({ step: i, exitCode: res.exitCode }).toEqual({ step: i, exitCode: step.expect.exitCode });
    expect({ step: i, stdout: res.stdout ?? null }).toEqual({ step: i, stdout: step.expect.stdout });
    if (step.expect.stderr !== undefined) {
     expect({ step: i, stderr: res.stderr ?? null }).toEqual({ step: i, stderr: step.expect.stderr });
    }
    if (step.expect.stderrContains) {
     for (const needle of step.expect.stderrContains) {
      expect(res.stderr ?? "").toContain(needle);
     }
    }
   }

   if (row.expectJournalAbsent) {
    const sessDir = join(home, "openclaw", "sessions");
    const entries = existsSync(sessDir)
     ? readdirSync(sessDir)
        .filter((f) => f.endsWith(".jsonl"))
        .flatMap((f) => readJournal(join(sessDir, f)))
     : [];
    for (const customType of row.expectJournalAbsent) {
     expect(entries.some((e) => e.customType === customType)).toBe(false);
    }
   }

   const logDir = join(home, "log");
   const logs: LogRow[] = existsSync(logDir)
    ? readdirSync(logDir)
       .filter((f) => f.endsWith(".jsonl"))
       .flatMap((f) => readFileSync(join(logDir, f), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as LogRow))
    : [];
   if (row.expectLogTools) {
    expect(logs.filter((r): r is Extract<LogRow, { kind: "tool" }> => r.kind === "tool").map((r) => r.tool)).toEqual(
     row.expectLogTools,
    );
   }
   if (row.expectLogStopTexts) {
    expect(logs.filter((r): r is Extract<LogRow, { kind: "stop" }> => r.kind === "stop").map((r) => r.text)).toEqual(
     row.expectLogStopTexts,
    );
   }
   if (row.expectSessionHost !== undefined) {
    const sess = logs.find((r): r is Extract<LogRow, { kind: "session" }> => r.kind === "session");
    expect(sess?.host).toBe(row.expectSessionHost);
   }
  } finally {
   if (prevPaused === undefined) delete process.env.REFLEX_PAUSED;
   else process.env.REFLEX_PAUSED = prevPaused;
  }
 });
});
describe("conformance: driver guards", () => {
 test("flow host filters and prefix labels reject malformed fixtures", () => {
  const row: ReplayRow = { id: "invalid-fixture", files: {}, steps: [] };
  expect(() => hosts({ ...row, hosts: ["other"] as unknown as ReplayRow["hosts"] })).toThrow("invalid hosts");
  expect(() => hosts({ ...row, hosts: [] })).toThrow("invalid hosts");
  expect(() => hosts({ ...row, hosts: ["omp", "omp"] })).toThrow("invalid hosts");
  expect(() => hosts({ ...row, steps: [{ signal: { event: "branch", before: "missing" } }] })).toThrow("missing prefix");
  expect(() => hosts({ ...row, steps: [{ label: "root", signal: { event: "compact" } }] })).toThrow("duplicate label");
 });
 test("every corpus is registered, nonempty, and fully replayed by executing its driver", () => {
  expect(readdirSync(DIR).filter((n) => n.endsWith(".jsonl")).sort()).toEqual(Object.keys(CORPORA).sort());
  for (const [name, driver] of Object.entries(CORPORA)) {
   const total = name === "flows.jsonl" ? (corpusRows(name) as ReplayRow[]).filter((r) => hosts(r).includes("omp")).length : corpusRows(name).length;
   expect([name, total > 0]).toEqual([name, true]);
   // rows whose replay body finished here; a deleted, skipped or empty replay cannot reach the corpus size
   if (driver === "test/conformance.test.ts") expect([name, replays.get(name) ?? 0]).toEqual([name, total]);
  }
 });

test("adapter-driver corpora rows each run and pass in the OMP adapter driver", () => {
  // Corpora replayed outside this file: execute the owning driver once per row instead of grepping its source.
  for (const name of Object.entries(CORPORA).filter(([, driver]) => driver === "test/omp/adapter.test.ts").map(([name]) => name)) {
   for (const row of corpusRows(name) as { id: string }[]) {
    const run = spawnSync(process.execPath, ["test", CORPORA[name]!, "-t", row.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")], { cwd: REPO, encoding: "utf8", timeout: 120_000 });
     const out = `${run.stdout}\n${run.stderr}`;
     const count = (word: string) => Number(new RegExp(`^\\s*(\\d+) ${word}$`, "m").exec(out)?.[1] ?? -1);
     expect([row.id, run.status, count("pass"), count("fail")]).toEqual([row.id, 0, 1, 0]);
   }
  }
 }, 600_000);

 test("corpus reader: identical blank-line rule and strict bytes in both drivers", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  expect(parseCorpus(enc('\n \t\r\n{"a":1}\r\n\r\n  \n{"b":2}'))).toEqual([{ a: 1 }, { b: 2 }]);
  expect(() => parseCorpus(Uint8Array.from([0xef, 0xbb, 0xbf, 0x0a, 0x7b, 0x7d]))).toThrow(); // a lone BOM line is not blank
  expect(() => parseCorpus(enc('\uFEFF{"a":1}'))).toThrow(); // a BOM before a row is not skipped
  expect(() => parseCorpus(enc('\u0085\n{"a":1}'))).toThrow(); // U+0085 is not blank
  expect(() => parseCorpus(enc('\u00a0\n{"a":1}'))).toThrow(); // nor is NBSP
  expect(() => parseCorpus(enc('\f\n{"a":1}'))).toThrow(); // nor form feed
  expect(() => parseCorpus(Uint8Array.from([0x7b, 0x22, 0xff, 0x22, 0x7d]))).toThrow(); // malformed UTF-8 is rejected, never replaced
 });

 test("conformance files are LF: .gitattributes pins them and no checkout translated them", () => {
  expect(utf8(join(REPO, ".gitattributes"))).toMatch(/^conformance\/\*\*\s+.*\beol=lf\b/m);
  const files = (readdirSync(DIR, { recursive: true }) as string[]).filter((f) => /\.(jsonl|md)$/.test(f));
  expect(files.length).toBeGreaterThan(0);
  expect(files.filter((f) => readFileSync(join(DIR, f)).includes(0x0d))).toEqual([]);
 });

 test("the import scanner reads syntax, not prose", () => {
  const text = [
   '// import x from "example"',
   "const doc = 'import y from \"other\"';",
   'import { a } from "./local";',
   `import type { T } from "${HOST_API}";`,
   'import z from "left-pad";',
   'export * from "node:fs";',
   'const lazy = import("lazy-dep");',
   'const r = require("cjs-dep");',
   'type I = import("type-dep").X;',
  ].join("\n");
  expect(moduleRefs(text)).toEqual([
   { spec: "./local", typeOnly: false }, { spec: HOST_API, typeOnly: true }, { spec: "left-pad", typeOnly: false }, { spec: "node:fs", typeOnly: false },
   { spec: "lazy-dep", typeOnly: false }, { spec: "cjs-dep", typeOnly: false }, { spec: "type-dep", typeOnly: true },
  ]);
  expect(offendingImports({ "m.ts": text })).toEqual(["m.ts: left-pad", "m.ts: lazy-dep", "m.ts: cjs-dep", "m.ts: type-dep"]);
  expect(offendingImports({ "v.ts": `import { x } from "${HOST_API}";` })).toEqual([`v.ts: ${HOST_API}`]); // the host API is type-only
 });

 test("package.json declares no runtime dependencies and src imports only relative, node:, or type-only host modules", () => {
  expect(declaredRuntimeDependencies({ devDependencies: { typescript: "^5" }, dependencies: { "left-pad": "1" }, peerDependencies: { x: "1" }, bundledDependencies: ["y"] })).toEqual(["left-pad", "x", "y"]);
  expect(declaredRuntimeDependencies(JSON.parse(utf8(join(REPO, "package.json"))))).toEqual([]);
  const files = srcFiles();
  expect(Object.keys(files).length).toBeGreaterThan(0);
  expect(offendingImports(files)).toEqual([]);
 });

 test("all non-OMP src/ files (cli, compile, core, hooks, loop, pi, claude-code, codex, runtime, tune, types.ts) have zero @oh-my-pi or src/omp imports", () => {
  const files = srcFiles();
  const neutral = Object.entries(files).filter(([f]) => {
   const norm = f.replace(/\\/g, "/");
   return !norm.startsWith("omp/");
  });
  expect(neutral.length).toBeGreaterThan(0);
  const violations = neutral.flatMap(([file, text]) =>
   moduleRefs(text)
    .filter((m) => m.spec === "@oh-my-pi" || m.spec.startsWith("@oh-my-pi/") || /(?:^|\/)omp(?:\/|$)/.test(m.spec))
    .map((m) => `${file}: ${m.spec}`));
  expect(violations).toEqual([]);
 });

 test("default and implicit homes stayed inside the temp sentinel, children included", () => {
  // Redirect took effect (a no-op redirect would make the leak check below vacuous) ...
  expect([process.env.REFLEX_HOME, process.env.HOME, process.env.USERPROFILE]).toEqual([sentinelReflex, sentinelUser, sentinelUser]);
  // Bun on POSIX resolves os.homedir() from the passwd entry, not the live HOME, so only Windows can assert the redirect there;
  // src/omp/session.ts takes REFLEX_HOME first, which the line above proves redirected.
  if (process.platform === "win32") expect(homedir()).toBe(sentinelUser);
  // ... and nothing in-process or in a child created REFLEX_HOME or ~/.reflex (log, learned, trust, config).
  expect([sentinelReflex, join(sentinelUser, ".reflex")].filter((p) => existsSync(p))).toEqual([]);
 });
});


