// #82 outcome dashboard: /reflex status summary and /reflex report over a temp home.
// Seeded learned rules + log rows; never the real ~/.reflex.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import extension from "../../src/omp";
import { projectKey, sha256 } from "../../src/core";
import { openLog } from "../../src/loop/log";
import { renderLearned } from "../../src/loop/learn";
import { makePi } from "./fake-host";
import type { LogRow } from "../../src/types";

const temps: string[] = [];
const originalHome = process.env.REFLEX_HOME;
afterEach(() => {
 if (originalHome === undefined) delete process.env.REFLEX_HOME;
 else process.env.REFLEX_HOME = originalHome;
 for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (): string => {
 const dir = mkdtempSync(join(tmpdir(), "reflex-omp-report-"));
 temps.push(dir);
 return dir;
};
const put = (path: string, value: string): void => {
 mkdirSync(dirname(path), { recursive: true });
 writeFileSync(path, value);
};

const setup = (config: Record<string, unknown> = { outcomeMinSamples: 2 }): { home: string; root: string } => {
 const home = temp();
 const root = temp();
 process.env.REFLEX_HOME = home;
 put(join(home, "config.json"), JSON.stringify(config));
 return { home, root };
};

const lessonFor = (key: string): string =>
 renderLearned({ on: "result", field: "text", source: "Error: missing", body: "Use the supported API.", ts: 1, tool: "bash", sig: "missing" }, key);

/** One scored episode: fail, fire (arm), then a retry that recovers or exhausts the window. */
const episode = (session: string, arm: "treated" | "control", recovers: boolean, hash: string, at: number): LogRow[] => {
 const fired: LogRow = {
  ts: at + 2, kind: "fired", reflex: "lesson", hash, event: "result", action: "inject",
  shadow: false, delivered: arm === "treated", holdout: arm === "control", snippet: "Use the supported API.",
  call: `${session}-c1`, session,
 };
 const rows: LogRow[] = [
  { ts: at, kind: "tool", tool: "bash", command: "uv inspect.py", call: `${session}-c1`, session },
  { ts: at + 1, kind: "result", tool: "bash", text: "Error: missing", error: true, call: `${session}-c1`, session },
  fired,
 ];
 if (recovers) {
  rows.push(
   { ts: at + 3, kind: "tool", tool: "bash", command: "uv inspect.py --supported", call: `${session}-c2`, session },
   { ts: at + 4, kind: "result", tool: "bash", text: "ok", error: false, call: `${session}-c2`, session },
  );
 } else {
  for (let i = 2; i <= 4; i++) {
   rows.push(
    { ts: at + i, kind: "tool", tool: "bash", command: "uv inspect.py", call: `${session}-c${i}`, session },
    { ts: at + i, kind: "result", tool: "bash", text: "Error: missing", error: true, call: `${session}-c${i}`, session },
   );
  }
 }
 return rows;
};

/** Helping evidence: every treated session recovers, half the control sessions do not. */
const helpingEvidence = (hash: string, at: number): LogRow[] => [
 ...episode("s-treated-1", "treated", true, hash, at),
 ...episode("s-treated-2", "treated", true, hash, at + 10),
 ...episode("s-control-1", "control", true, hash, at + 20),
 ...episode("s-control-2", "control", false, hash, at + 30),
];

const start = async (root: string) => {
 const host = makePi(root);
 extension(host.pi);
 await host.emit("session_start", {});
 return host;
};

test("/reflex status summarizes evidence states and drops the raw first-five outcome lines", async () => {
 const { home, root } = setup();
 const key = projectKey(root);
 put(join(home, "learned", key, "lesson.md"), lessonFor(key));
 const log = openLog(home, key);
 for (const row of helpingEvidence(sha256(lessonFor(key)), 1_000)) log.append(row);
 const host = await start(root);
 await host.command()!.handler("trust", host.ctx);
 await host.command()!.handler("", host.ctx);
 const status = host.notifies.at(-1)!;
 expect(status).toContain("outcomes: helping 1, collecting 0, not needed 0, not helping 0");
 expect(status).toContain("top margins: lesson +50.0pt");
 expect(status).not.toContain("outcomes (recovered sessions)");
 expect(status).not.toContain("with hint"); // raw per-rule counts are the report's job now
});

test("/reflex report tables harness rules from pooled logs and marks an incomplete pool", async () => {
 const { home, root } = setup();
 const key = projectKey(root);
 put(join(home, "learned", "_harness", "lesson.md"), lessonFor("_harness"));
 // pooled evidence lives in a *different* project's log
 const other = openLog(home, "otherproj");
 for (const row of helpingEvidence(sha256(lessonFor("_harness")), 1_000)) other.append(row);
 let host = await start(root);
 await host.command()!.handler("report", host.ctx);
 let report = host.notifies.at(-1)!;
 expect(report).toContain("harness  lesson  helping");
 expect(report).toContain("+50.0pt");
 expect(report).toContain("pooled 2 project log(s)");
 expect(report).toContain("since last view: first view");

 put(join(home, "log", "bad.jsonl"), "{truncated\n");
 host = await start(root);
 await host.command()!.handler("report", host.ctx);
 report = host.notifies.at(-1)!;
 expect(report).toContain("pool incomplete");
 expect(report).toContain("harness  lesson  pool incomplete");
 expect(report).not.toContain("helping  2/2");
});

test("/reflex report lists deleted rules with their verdict reason", async () => {
 const { home, root } = setup();
 const key = projectKey(root);
 const hash = sha256(lessonFor(key));
 put(join(home, "learned", key, "lesson.md"), lessonFor(key));
 openLog(home, key).append({
  ts: 2_000, kind: "verdict", reflex: "lesson", hash, identity: "a1b2c3d4e5f60718",
  reason: "outcome: with hint 1/2 sessions recovered, without 2/2 — no measurable help", session: "reviewer",
 });
 const host = await start(root);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("deleted rules:");
 expect(report).toContain("identity a1b2c3d4e5f60718");
 expect(report).toContain("no measurable help");
});

test("/reflex report stamps the last view and counts only newer rows", async () => {
 const { home, root } = setup();
 const key = projectKey(root);
 const hash = sha256(lessonFor(key));
 put(join(home, "learned", key, "lesson.md"), lessonFor(key));
 const log = openLog(home, key);
 const lastView = 5_000;
 const fire = (session: string, at: number): LogRow => ({
  ts: at, kind: "fired", reflex: "lesson", hash, event: "result", action: "inject",
  shadow: true, delivered: false, snippet: "Use the supported API.", session,
 });
 log.append(fire("old-1", 1_000)); // before the last view: never counted
 log.append(fire("new-1", 6_000));
 log.append(fire("new-2", 7_000));
 log.append({ ts: 8_000, kind: "verdict", reflex: "lesson", hash, identity: "a1b2c3d4e5f60718", reason: "pruned", session: "reviewer" });
 put(join(home, "report.json"), JSON.stringify({ lastView }));
 const host = await start(root);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("since last view");
 expect(report).toContain("2 fire(s), 2 session(s), 1 rule(s) deleted");
 const stamp = JSON.parse(readFileSync(join(home, "report.json"), "utf8")) as { lastView: number };
 expect(stamp.lastView).toBeGreaterThan(lastView);
 expect(existsSync(join(home, "report.json"))).toBe(true);
 // a second report sees only rows newer than the stamp
 await host.command()!.handler("report", host.ctx);
 const again = host.notifies.at(-1)!;
 expect(again).toContain("0 fire(s), 0 session(s), 0 rule(s) deleted");
});

test("/reflex help stops after the help text and never falls through to status", async () => {
 const { root } = setup();
 const host = await start(root);
 const before = host.notifies.length;
 await host.command()!.handler("help", host.ctx);
 expect(host.notifies.length).toBe(before + 1);
 const help = host.notifies.at(-1)!;
 expect(help).toContain("reflex: /reflex [status] | report");
 expect(help).not.toContain("reflex project"); // the status block must not follow
});

test("/reflex report keeps the baseline when the pool is incomplete", async () => {
 const { home, root } = setup();
 const key = projectKey(root);
 const hash = sha256(lessonFor(key));
 put(join(home, "learned", key, "lesson.md"), lessonFor(key));
 // a fixed ancient baseline: any stamp this buggy path writes (Date.now()) differs from it
 const baseline = 1_000;
 put(join(home, "report.json"), JSON.stringify({ lastView: baseline }));
 // another project's log gains a fire after the baseline
 openLog(home, "otherproj").append({
  ts: 2_000, kind: "fired", reflex: "lesson", hash, event: "result", action: "inject",
  shadow: true, delivered: false, snippet: "Use the supported API.", session: "other-session",
 });
 // the pool breaks: this report must leave the baseline untouched
 put(join(home, "log", "bad.jsonl"), "{truncated\n");
 let host = await start(root);
 await host.command()!.handler("report", host.ctx);
 expect(host.notifies.at(-1)).toContain("pool incomplete");
 const stamp = JSON.parse(readFileSync(join(home, "report.json"), "utf8")) as { lastView: number };
 expect(stamp.lastView).toBe(baseline);
 // the pool heals: the fire from the blind window is still reported
 rmSync(join(home, "log", "bad.jsonl"));
 host = await start(root);
 await host.command()!.handler("report", host.ctx);
 expect(host.notifies.at(-1)).toContain("1 fire(s), 1 session(s), 0 rule(s) deleted");
});

test("/reflex report scopes a project rule's last fire to this worktree", async () => {
 const { home, root } = setup({ outcomeMinSamples: 1, learnedInRepo: true });
 const hash = sha256(lessonFor("_")); // the lesson body/hash is key-independent
 put(join(root, ".reflex", "learned", "lesson.md"), lessonFor("_"));
 const log = openLog(home, projectKey(root));
 const fire = (at: number, firedIn: string): LogRow => ({
  ts: at, kind: "fired", reflex: "lesson", hash, event: "result", action: "inject",
  shadow: true, delivered: false, snippet: "Use the supported API.", session: `s-${at}`, root: firedIn,
 });
 log.append(fire(1_000, root)); // this worktree
 log.append(fire(90_000_000, join(home, "sibling"))); // sibling: newer but not this worktree's
 const host = await start(root);
 await host.command()!.handler("trust", host.ctx);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("1970-01-01"); // own fire, day(1_000)
 expect(report).not.toContain("1970-01-02"); // sibling fire, day(90_000_000)
});

test("/reflex report keeps the window when delivering the report fails", async () => {
 const { home, root } = setup();
 const key = projectKey(root);
 put(join(home, "learned", key, "lesson.md"), lessonFor(key));
 const host = await start(root);
 host.ctx.ui.notify = () => {
  throw new Error("delivery failed");
 };
 await host.command()!.handler("report", host.ctx);
 // the report was never shown, so the baseline must not have advanced past its rows
 expect(existsSync(join(home, "report.json"))).toBe(false);
});

test("/reflex report warns when the last-view stamp cannot be written", async () => {
 const { home, root } = setup();
 const key = projectKey(root);
 put(join(home, "learned", key, "lesson.md"), lessonFor(key));
 mkdirSync(join(home, "report.json")); // a directory where the stamp belongs: every write fails
 const host = await start(root);
 await host.command()!.handler("report", host.ctx);
 const last = host.notifies.at(-1)!;
 expect(last).toContain("stamp");
});

test("/reflex report refuses an oversized last-view stamp instead of trusting it", async () => {
 const { home, root } = setup();
 const key = projectKey(root);
 put(join(home, "learned", key, "lesson.md"), lessonFor(key));
 // valid JSON far past any sane stamp size: an unbounded reader would trust its lastView
 put(join(home, "report.json"), `{"lastView": 1000, "pad": "${"a".repeat(132_000)}"}`);
 const host = await start(root);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("first view");
 // the atomic replace leaves no temp litter behind
 expect(readdirSync(home).filter((name) => name.includes(".tmp"))).toEqual([]);
});


// ---- Roadmap C1 (expected red): flows, compiled rules, labelled estimates, trace links ----------
// Layout-free by construction:
//   * flow / compiled / estimate checks use values distinctive enough (and ids unique enough) to be
//     checked anywhere in the report; count↔label and stage↔status association is proved on the typed
//     seam (test/loop/flow-report.test.ts), not by position here;
//   * trace checks select EXACTLY ONE blank-line-delimited block that names all three ratified stage
//     words (harvest, admission, outcome) AND the expected rule id — wherever the id sits in it and in
//     whatever field order — and read each stage's status from the text running from that stage's
//     label to the next stage label. A stage is "present" only with a nonempty, recognised positive
//     value, "absent" only with recognised absence wording; an empty or unrecognised value is neither.
//     Each stage is asserted INDEPENDENTLY in every fixture.
// BEHAVIORAL RED: unmet until a real implementation seam exists; no stubs were added.

const inText = (text: string, n: number | string): boolean => new RegExp(`(?<![\\d.])${String(n).replace(/\B(?=(\d{3})+$)/, ",?")}(?!\\d)`).test(text);
/** any wording for "this stage has no evidence". Deliberately excludes "missing": a mined signature may contain it. */
const ABSENT = /\b(absent|none|unmeasured|not measured|no measurable|n\/a|not admitted|unadmitted|untrusted|no provenance|no harvest)\b/i;
const fractions = (text: string): string[] => text.match(/\b\d+\/\d+\b/g) ?? [];
const STAGES = ["harvest", "admission", "outcome"] as const;
/** every blank-line-delimited block naming all three stages AND `id` (a stage block with no identity is anonymous and never selected) */
const traceBlocks = (report: string, id: string): string[] =>
 report.split(/\n\s*\n/).filter((b) => b.includes(id) && STAGES.every((w) => new RegExp(`\\b${w}`, "i").test(b)));
/** the one trace block of the expected rule: zero or several matching blocks is a failure, not a pick */
const traceText = (report: string, id: string): string => {
 const blocks = traceBlocks(report, id);
 expect(blocks).toHaveLength(1);
 return blocks[0]!;
};
/** the text of one stage: from its label up to the next stage label (or the end of the text) */
const stageText = (trace: string, stage: (typeof STAGES)[number]): string => {
 const at = trace.search(new RegExp(`\\b${stage}`, "i"));
 if (at < 0) return "";
 const rest = trace.slice(at + stage.length);
 const next = rest.search(new RegExp(`\\b(${STAGES.filter((w) => w !== stage).join("|")})`, "i"));
 return next < 0 ? rest : rest.slice(0, next);
};
/** recognised positive status or evidence per stage (the renderer picks wording from these; fractions are outcome evidence) */
const POSITIVE: Record<(typeof STAGES)[number], RegExp> = {
 harvest: /\b(present|mined|harvested|provenance|learned)\b|\btool=|\bsig=|\d{4}-\d{2}-\d{2}/i,
 admission: /\b(present|admitted|trusted|loaded|active|shadow)\b/i,
 outcome: /\b(present|measured|recovered)\b|\b\d+\/\d+\b/i,
};
/** the stage's text without its label punctuation; empty means the field has no value */
const value = (trace: string, stage: (typeof STAGES)[number]): string =>
 stageText(trace, stage).replace(/^[\s:=|,;·()\-–—]+|[\s:=|,;·()\-–—]+$/g, "").replace(/\s+/g, " ");
const absent = (trace: string, stage: (typeof STAGES)[number]): boolean => value(trace, stage) !== "" && ABSENT.test(value(trace, stage));
const present = (trace: string, stage: (typeof STAGES)[number]): boolean => {
 const v = value(trace, stage);
 return v !== "" && !ABSENT.test(v) && POSITIVE[stage].test(v);
};

const flowRow = (flow: string, hash: string, event: string, at: number, session: string, extra: Record<string, unknown> = {}): LogRow =>
 ({ ts: at, kind: "flow", flow, hash, event, session, ...extra }) as LogRow;
const fireRow = (reflex: string, hash: string, at: number, session: string, extra: Partial<Extract<LogRow, { kind: "fired" }>> = {}): LogRow => ({
 ts: at, kind: "fired", reflex, hash, event: "result", action: "inject", shadow: true, delivered: false, snippet: "x", session, ...extra,
});

const PROVENANCE = (skill: string, tokens?: number): string =>
 `<!-- reflex: compiled skill=${skill} sha256=${"ab".repeat(32)}${tokens === undefined ? "" : ` body-tokens=${tokens}`} -->`;
const packRule = (match: string, footer = ""): string =>
 `---\non: result\nmatch: text~${match}\ndo: inject\nonce: session\nstate: shadow\n---\nHint for ${match}.\n${footer ? `\n${footer}\n` : ""}`;
// a flow that passes the load-time check (SPEC §13.3): every step reachable, no deadlock. The earlier fixture carried an
// unreachable `## out` step (check E3), so the loader rejected it and no compiled flow was ever loaded.
const flowSource = (footer = ""): string =>
 `---\nflow: 1\nstart: prompt text~github-pr-gate\n---\n## facts\nfrom: command~post_verdict\nz: y\n\n## publish\nwhen: z=?\nact: command~--verdict PASS\nsets: z\nPublish.\n\n## fin\nwhen: z=y\nterminal: done\nDone.\n${footer ? `\n${footer}\n` : ""}`;

test("/reflex report presents each flow's five counts and ignores reentry, discard and facts rows", async () => {
 const { home, root } = setup();
 const log = openLog(home, projectKey(root));
 let t = 1_000;
 const events: [string, number][] = [["start", 17], ["step", 23], ["block", 29], ["stuck", 31], ["done", 37], ["reentry", 41], ["discard", 43], ["facts", 47]];
 for (const [event, count] of events) for (let i = 0; i < count; i++) log.append(flowRow("pack/pr-gate", "hf", event, t++, `s${i}`));
 const host = await start(root);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("pr-gate");
 for (const n of [17, 23, 29, 31, 37]) expect(inText(report, n)).toBe(true);
 for (const word of ["start", "step", "block", "stuck", "done"]) expect(report.toLowerCase()).toContain(word);
 for (const n of [41, 43, 47]) expect(inText(report, n)).toBe(false);
});

test("/reflex report says there is no flow activity instead of printing flow counters", async () => {
 const { root } = setup();
 const host = await start(root);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toMatch(/no flow/i);
 expect(report).not.toMatch(/\bstarts?\b/i);
});

test("/reflex report counts only the current revision of a compiled rule, not ordinary rules or an older revision", async () => {
 const { home, root } = setup();
 const compiled = packRule("compiled error", PROVENANCE("ship", 900));
 put(join(home, "packs", "compiled", "compiled-rule.md"), compiled);
 put(join(home, "packs", "compiled", "ordinary-rule.md"), packRule("ordinary error"));
 const log = openLog(home, projectKey(root));
 for (let i = 0; i < 61; i++) log.append(fireRow("compiled-rule", sha256(compiled), 1_000 + i, `c${i}`));
 for (let i = 0; i < 53; i++) log.append(fireRow("ordinary-rule", sha256(packRule("ordinary error")), 2_000 + i, `o${i}`));
 for (let i = 0; i < 73; i++) log.append(fireRow("compiled-rule", sha256("an older revision"), 3_000 + i, `old${i}`)); // same id, other hash
 const host = await start(root);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("compiled-rule");
 expect(inText(report, 61)).toBe(true);
 expect(inText(report, 73)).toBe(false); // the stale revision
 expect(inText(report, 134)).toBe(false); // 61 + 73 conflated
 expect(report).not.toContain("ordinary-rule");
 expect(inText(report, 53)).toBe(false);
});

test("/reflex report puts a number on the estimate only from compiled provenance and sessions that never read the skill, and labels it", async () => {
 const { home, root } = setup();
 const source = flowSource(PROVENANCE("pr-gate", 1_200));
 put(join(home, "packs", "compiled", "compiled-gate.md"), source);
 const hash = sha256(source);
 const log = openLog(home, projectKey(root));
 for (const s of ["a", "b", "c", "d"]) log.append(flowRow("pack/compiled-gate", hash, "start", 1_000, s));
 log.append(flowRow("pack/compiled-gate", hash, "reentry", 1_001, "a")); // the same session twice is one session
 log.append(flowRow("pack/compiled-gate", sha256("an older revision"), "start", 1_002, "e")); // not this compiled form
 log.append({ ts: 1_003, kind: "tool", tool: "read", path: "C:\\Users\\x\\.omp\\skills\\pr-gate\\SKILL.md", call: "r1", session: "c" });
 log.append({ ts: 1_003, kind: "tool", tool: "read", path: "skill://other-skill", call: "r2", session: "d" }); // unrelated skill: d stays eligible
 const host = await start(root);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(inText(report, 3_600)).toBe(true); // a, b, d × 1,200
 expect(report).toMatch(/estimate/i);
 expect(inText(report, 4_800)).toBe(false); // c read the skill
 expect(inText(report, 6_000)).toBe(false); // e's older revision
 expect(report).not.toMatch(/\bsaved\b|\bsavings?\b/i);
});

test("/reflex report shows an unavailable estimate, not a zero, when the compiled footer has no body size", async () => {
 const { home, root } = setup();
 const source = flowSource(PROVENANCE("pr-gate")); // names the skill, not its body size
 put(join(home, "packs", "compiled", "compiled-gate.md"), source);
 openLog(home, projectKey(root)).append(flowRow("pack/compiled-gate", sha256(source), "start", 1_000, "a"));
 const host = await start(root);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("compiled-gate");
 expect(report).toMatch(/estimate/i);
 expect(report).toMatch(/unavailable|unknown|no (provenance|size)|not available/i);
 const estimates = report.split(/\n\s*\n/).find((block) => /token estimates/i.test(block));
 expect(estimates).toBeDefined();
 expect(estimates).not.toMatch(/\b0\s+tokens?\b|\btokens?\W+0\b/i);
});

test("an untrusted project flow and rule with valid compiled footers are never admitted and yield no estimate or compiled count", async () => {
 const { home, root } = setup();
 const source = flowSource(PROVENANCE("pr-gate", 1_200));
 put(join(root, ".reflex", "untrusted-gate.md"), source); // project scope, never trusted
 const rule = packRule("quarantined", PROVENANCE("ship", 900));
 put(join(root, ".reflex", "untrusted-rule.md"), rule);
 const log = openLog(home, projectKey(root));
 for (const s of ["a", "b", "c"]) log.append(flowRow("project/untrusted-gate", sha256(source), "start", 1_000, s));
 for (let i = 0; i < 59; i++) log.append(fireRow("untrusted-rule", sha256(rule), 2_000 + i, `u${i}`));
 const host = await start(root); // no /reflex trust
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(inText(report, 3_600)).toBe(false);
 expect(inText(report, 59)).toBe(false);
 expect(report).not.toMatch(/estimate/i);
 await host.command()!.handler("", host.ctx);
 expect(host.notifies.at(-1)).toMatch(/untrusted/i); // the existing gate still holds: the footer is metadata, not a credential
});

/** Two writer sessions each make the same correction, then `/reflex learn` really mines, admits and trusts it. */
const minedRule = async (config: Record<string, unknown>) => {
 const { home, root } = setup({ outcomeMinSamples: 2, autonomy: "inject-only", learnedWrites: "auto", ...config });
 const key = projectKey(root);
 const host = makePi(root);
 extension(host.pi);
 for (let i = 0; i < 2; i++) {
  await host.emit("session_start", {});
  await host.emit("tool_call", { toolName: "bash", input: { command: "python x.py" } });
  await host.emit("before_agent_start", { prompt: "no, use uv run for python here", systemPrompt: "" });
 }
 await host.command()!.handler("learn", host.ctx);
 expect(host.notifies.at(-1)).toContain("applied create");
 const names = readdirSync(join(home, "learned", key)).filter((n) => n.endsWith(".md"));
 expect(names).toHaveLength(1);
 const id = names[0]!.replace(/\.md$/, "");
 return { host, home, key, id, hash: sha256(readFileSync(join(home, "learned", key, names[0]!), "utf8")) };
};

test("trace, mined and trusted with measured arms: harvest, admission and outcome are each present", async () => {
 const m = await minedRule({});
 for (const row of helpingEvidence(m.hash, 5_000)) openLog(m.home, m.key).append(row); // real recovery episodes, both arms
 await m.host.command()!.handler("report", m.host.ctx);
 const report = m.host.notifies.at(-1)!;
 expect(report).toContain(m.id);
 const trace = traceText(report, m.id);
 expect(present(trace, "harvest")).toBe(true);
 expect(present(trace, "admission")).toBe(true);
 expect(present(trace, "outcome")).toBe(true);
 expect(fractions(stageText(trace, "outcome"))).toEqual(expect.arrayContaining(["2/2", "1/2"])); // the two arms
});

test("trace, mined and trusted but fire-only: harvest and admission are present and the outcome is absent", async () => {
 const m = await minedRule({});
 // 37 fires with no call id and no tool/result rows: activity the outcome scorer cannot measure
 for (let i = 0; i < 37; i++) openLog(m.home, m.key).append(fireRow("lesson", m.hash, 6_000 + i, `f${i}`));
 await m.host.command()!.handler("report", m.host.ctx);
 const trace = traceText(m.host.notifies.at(-1)!, m.id);
 expect(present(trace, "harvest")).toBe(true);
 expect(present(trace, "admission")).toBe(true);
 expect(absent(trace, "outcome")).toBe(true);
 expect(present(trace, "outcome")).toBe(false);
 expect(fractions(stageText(trace, "outcome"))).toEqual([]); // no arm numbers invented
 expect(inText(trace, 37)).toBe(true); // the activity itself is still shown as activity
});

test("trace, trusted hand-written rule with measured arms: harvest is absent, admission and outcome are present", async () => {
 const { home, root } = setup({ outcomeMinSamples: 2 });
 const hand = "---\non: result\nmatch: text~Error: missing\ndo: inject\nstate: shadow\n---\nHand written hint.\n";
 put(join(home, "hand-note.md"), hand); // user scope: auto-trusted, no learned footer
 for (const row of helpingEvidence(sha256(hand), 1_000)) openLog(home, projectKey(root)).append(row);
 const host = await start(root);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("hand-note");
 const trace = traceText(report, "hand-note");
 expect(absent(trace, "harvest")).toBe(true);
 expect(present(trace, "harvest")).toBe(false);
 expect(present(trace, "admission")).toBe(true);
 expect(present(trace, "outcome")).toBe(true);
 expect(fractions(stageText(trace, "outcome"))).toEqual(expect.arrayContaining(["2/2", "1/2"]));
});

test("trace, untrusted learned rule: harvest is present, admission and outcome are absent, history is not presented as outcome", async () => {
 const { home, root } = setup({ outcomeMinSamples: 2 });
 const key = projectKey(root);
 const host = makePi(root);
 extension(host.pi);
 await host.emit("session_start", {});
 await host.command()!.handler("trust", host.ctx); // nothing yet; the file written next stays untrusted
 const source = lessonFor(key);
 put(join(home, "learned", key, "quarantined-one.md"), source);
 for (const row of helpingEvidence(sha256(source), 1_000)) openLog(home, key).append(row);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("quarantined-one");
 const trace = traceText(report, "quarantined-one");
 expect(present(trace, "harvest")).toBe(true);
 expect(absent(trace, "admission")).toBe(true);
 expect(present(trace, "admission")).toBe(false);
 expect(absent(trace, "outcome")).toBe(true);
 expect(present(trace, "outcome")).toBe(false);
 expect(fractions(stageText(trace, "outcome"))).toEqual([]); // the held-out recovery numbers are not outcome evidence for a rule that never loaded
});

test("trace, a mined rule with a compiled footer stacked under its learned footer: loads as learned, harvest present, compiled fires counted", async () => {
 const { home, root } = setup({ outcomeMinSamples: 2 });
 const key = projectKey(root);
 const body = lessonFor(key).replace("state: shadow", "state: active");
 const stacked = `${body}${PROVENANCE("pr-gate", 1_200)}\n`;
 put(join(home, "learned", key, "stacked-rule.md"), stacked);
 const log = openLog(home, key);
 for (let i = 0; i < 41; i++) log.append(fireRow("stacked-rule", sha256(stacked), 7_000 + i, `st${i}`));
 const host = await start(root);
 await host.command()!.handler("trust", host.ctx);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 const trace = traceText(report, "stacked-rule"); // learned: it is traced
 expect(present(trace, "harvest")).toBe(true); // from the learned footer beneath the compiled one
 expect(present(trace, "admission")).toBe(true);
 expect(inText(report, 41)).toBe(true); // and its compiled provenance is recognized: its fires are reported
 expect(report).toMatch(/compiled/i);
});

// ---- counterexamples for the trace helpers themselves (no host): the selectors must reject malformed traces ----

const good = "rule: some-rule\nharvest: mined 2026-10-01\nadmission: trusted\noutcome: 2/2 vs 1/2";

test("trace helper accepts a well-formed block regardless of field order and id position", () => {
 const shuffled = "outcome: 2/2 vs 1/2\nadmission: trusted\nharvest: mined 2026-10-01\nrule: some-rule";
 for (const block of [good, shuffled]) {
  const t = traceText(block, "some-rule");
  expect(present(t, "harvest") && present(t, "admission") && present(t, "outcome")).toBe(true);
 }
 const dashed = "some-rule\nharvest: absent\nadmission: not admitted\noutcome: unmeasured";
 const a = traceText(dashed, "some-rule");
 expect(absent(a, "harvest") && absent(a, "admission") && absent(a, "outcome")).toBe(true);
});

test("trace helper rejects an anonymous all-stage block that does not name the rule", () => {
 const anonymous = "harvest: mined 2026-10-01\nadmission: trusted\noutcome: 2/2 vs 1/2";
 expect(traceBlocks(anonymous, "some-rule")).toEqual([]);
 expect(() => traceText(anonymous, "some-rule")).toThrow();
});

test("trace helper rejects several matching blocks instead of picking one", () => {
 expect(() => traceText(`${good}\n\n${good}`, "some-rule")).toThrow();
 expect(traceBlocks(`${good}\n\nsome-rule only mentions the id`, "some-rule")).toHaveLength(1);
});

test("trace helper treats an empty or unrecognised stage value as neither present nor absent", () => {
 const empty = "rule: some-rule\nharvest:\nadmission: trusted\noutcome: 2/2 vs 1/2";
 const e = traceText(empty, "some-rule");
 expect(present(e, "harvest")).toBe(false);
 expect(absent(e, "harvest")).toBe(false);
 const noise = "rule: some-rule\nharvest: ???\nadmission: trusted\noutcome: 2/2 vs 1/2";
 const n = traceText(noise, "some-rule");
 expect(present(n, "harvest")).toBe(false);
 expect(absent(n, "harvest")).toBe(false);
 const labelOnly = "rule: some-rule harvest admission outcome";
 const l = traceText(labelOnly, "some-rule");
 for (const stage of STAGES) expect([stage, present(l, stage), absent(l, stage)]).toEqual([stage, false, false]);
});

test("trace helper: a present outcome needs evidence, not just the absence of absence wording", () => {
 const vague = "rule: some-rule\nharvest: mined\nadmission: trusted\noutcome: pending review";
 const t = traceText(vague, "some-rule");
 expect(present(t, "outcome")).toBe(false);
 expect(absent(t, "outcome")).toBe(false);
});

test.each(["actual", "estimate", "mixed"] as const)("/reflex report labels %s session exposures without changing helpfulness", async (basis) => {
 const { home, root } = setup({ outcomeMinSamples: 5 });
 const key = projectKey(root);
 const source = lessonFor(key);
 const hash = sha256(source);
 put(join(home, "learned", key, "lesson.md"), source);
 const log = openLog(home, key);
 for (const arm of ["treated", "control"] as const) {
  for (let i = 0; i < 5; i++) {
   const session = `usage-${arm}-${i}`;
   for (const row of episode(session, arm, arm === "treated", hash, 1_000 + i * 10)) log.append(row);
   log.append({
    ts: 2_000 + i, kind: "end", session, tokens_in: arm === "treated" ? 10 : 20,
    tokens_out: 2, cost_usd: arm === "treated" ? 0.5 : 0.4, elapsed_ms: arm === "treated" ? 2000 : 1000,
    ...(basis === "estimate" || (basis === "mixed" && arm === "treated" && i === 0) ? { cost_basis: "estimate" as const } : {}),
   });
  }
 }
 const host = await start(root);
 await host.command()!.handler("trust", host.ctx);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("helping");
 expect(report).not.toContain("not helping");
 expect(report).toContain(`+$0.1000 [${basis}]`);
 expect(report).toContain("+1000ms");
 expect(report).toContain("cost_usd:5/5");
 expect(report).toContain("tokens_in:5/5");
 expect(report).toContain("Session exposure deltas");
 expect(report).toContain("not additive");
});

test("/reflex report keeps recovery denominators when price coverage is below five", async () => {
 const { home, root } = setup({ outcomeMinSamples: 5 });
 const key = projectKey(root);
 const source = lessonFor(key);
 const hash = sha256(source);
 put(join(home, "learned", key, "lesson.md"), source);
 const log = openLog(home, key);
 for (const arm of ["treated", "control"] as const) {
  for (let i = 0; i < 5; i++) {
   const session = `missing-${arm}-${i}`;
   for (const row of episode(session, arm, arm === "treated", hash, 1_000 + i * 10)) log.append(row);
   log.append({
    ts: 2_000 + i, kind: "end", session, elapsed_ms: 1000,
    ...(arm === "control" || i < 4 ? { cost_usd: 0 } : {}),
   });
  }
 }
 const host = await start(root);
 await host.command()!.handler("trust", host.ctx);
 await host.command()!.handler("report", host.ctx);
 const report = host.notifies.at(-1)!;
 expect(report).toContain("+100.0pt");
 expect(report).toContain("cost_usd:4/5");
 expect(report).toContain("unmeasured");
 expect(report).toContain("$0.0000 [actual]");
 expect(report).not.toContain("$0 saved");
});
