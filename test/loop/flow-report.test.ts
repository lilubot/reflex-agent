// Regression contract (roadmap C1): the pure reporting seam behind `/reflex report`.
//
// New exports from src/loop/dashboard.ts (names and field names are the contract; layout is not):
//   flowStats(rows): { flow: string; starts: number; steps: number; blocks: number; stuck: number; done: number }[]
//   compiledFires(rows, compiled: { id: string; hash: string }[]): { id: string; fires: number; shadow: number; delivered: number }[]
//   compiledProvenance(source: string): { skill: string; sha256: string; bodyTokens?: number } | undefined
//   flowTokenEstimate(rows, flows: { flow: string; hash: string; provenance?: Provenance }[]):
//       { flow: string; sessions: number; tokens?: number; label: string }[]
//   traceLinks({ files: { id: string; content: string; trusted: boolean }[]; rows; config }):
//       { id: string; hash: string; harvest: Stage; admission: Stage; outcome: Stage; fires: number }[]
//     where Stage = { status: "present" | "absent" } plus stage detail; `outcome` is present only for a
//     rule with MEASURABLE episodes (src/loop/outcome.ts), never for fire activity alone.
//   flowRunStats(rows): { flow; hash; activations; doneRuns; waitUserRuns; stuckRuns; brakeRuns; stopBlocks;
//       turnBlocks; divergences; rejects: {label,count}[]; turns: {label,count}[] }[] — per flow AND revision
//       hash, counted per activation (start/reentry); turns labels are `current <- attempted`.
//   flowRunReportLines(stats): string[] — the offline per-revision section: per-activation rates,
//       top three reject reasons and out-of-turn pairs.
// Compiled-skill provenance is the footer `<!-- reflex: compiled skill=<name> sha256=<hex> body-tokens=<n> -->`
// (body-tokens optional) at the end of the compiled file; recorded as an open contract choice in the report.


import { expect, test } from "bun:test";
import { parseReflex, sha256 } from "../../src/core";
import { renderLearned } from "../../src/loop/learn";
import { compiledFires, compiledProvenance, flowRunReportLines, flowRunStats, flowStats, flowTokenEstimate, traceLinks } from "../../src/loop/dashboard";
import { DEFAULT_CONFIG, type LogRow } from "../../src/types";

const flow = (flowKey: string, event: string, at: number, session: string, hash = "h1"): LogRow =>
 ({ ts: at, kind: "flow", flow: flowKey, hash, event, session }) as LogRow;
const fire = (reflex: string, hash: string, at: number, session: string, over: Partial<Extract<LogRow, { kind: "fired" }>> = {}): LogRow => ({
 ts: at, kind: "fired", reflex, hash, event: "result", action: "inject", shadow: false, delivered: true, snippet: "x", session, ...over,
});

test("flowStats counts each flow's starts, steps, blocks, stuck and done and nothing else", () => {
 const rows: LogRow[] = [
  flow("pack/gate", "start", 1, "a"), flow("pack/gate", "step", 2, "a"), flow("pack/gate", "step", 3, "a"),
  flow("pack/gate", "block", 4, "a"), flow("pack/gate", "reentry", 5, "a"), flow("pack/gate", "facts", 5, "a"),
  flow("pack/gate", "done", 6, "a"), flow("pack/gate", "start", 7, "b"), flow("pack/gate", "stuck", 8, "b"),
  flow("pack/gate", "discard", 9, "b"), flow("user/other", "start", 10, "c"),
 ];
 const stats = flowStats(rows);
 expect(stats.find((s) => s.flow === "pack/gate")).toMatchObject({ starts: 2, steps: 2, blocks: 1, stuck: 1, done: 1 });
 expect(stats.find((s) => s.flow === "user/other")).toMatchObject({ starts: 1, steps: 0, blocks: 0, stuck: 0, done: 0 });
 expect(stats).toHaveLength(2);
});

test("flowStats over rows with no flow activity returns no entries, never zero-filled flows", () => {
 expect(flowStats([fire("lesson", "h", 1, "a")])).toEqual([]);
});

test("flowStats is independent of row order", () => {
 const rows = [flow("pack/gate", "start", 1, "a"), flow("pack/gate", "step", 2, "a"), flow("pack/gate", "done", 3, "a")];
 expect(flowStats([...rows].reverse())).toEqual(flowStats(rows));
});

test("compiledFires counts the compiled rule's own fires, split by shadow and delivered, and ignores ordinary rules and other revisions", () => {
 const rows: LogRow[] = [
  fire("compiled", "hc", 1, "s1", { shadow: true, delivered: false }),
  fire("compiled", "hc", 2, "s2", { shadow: true, delivered: false }),
  fire("compiled", "hc", 3, "s3"),
  fire("ordinary", "ho", 4, "s1"), fire("ordinary", "ho", 5, "s2"),
  fire("compiled", "hc-old", 6, "s4"), fire("compiled", "hc-old", 7, "s5"), // same id, an older revision's hash
 ];
 const out = compiledFires(rows, [{ id: "compiled", hash: "hc" }]);
 expect(out).toHaveLength(1);
 expect(out[0]).toMatchObject({ id: "compiled", fires: 3, shadow: 2, delivered: 1 });
});

test("compiledFires reports a compiled rule that never fired as an entry with zero fires, in a stable order", () => {
 const out = compiledFires([fire("b-rule", "hb", 1, "s")], [{ id: "b-rule", hash: "hb" }, { id: "a-rule", hash: "ha" }]);
 expect(out.map((r) => r.id)).toEqual(["a-rule", "b-rule"]);
 expect(out[0]).toMatchObject({ fires: 0 });
});

test("compiledProvenance reads the skill, source digest and displaced body size from the footer", () => {
 const digest = "cd".repeat(32);
 const source = `---\non: result\nmatch: text~x\ndo: inject\n---\nHint.\n\n<!-- reflex: compiled skill=pr-gate sha256=${digest} body-tokens=1200 -->\n`;
 expect(compiledProvenance(source)).toEqual({ skill: "pr-gate", sha256: digest, bodyTokens: 1200 });
 expect(compiledProvenance("---\non: result\nmatch: text~x\ndo: inject\n---\nHint.\n")).toBeUndefined();
});

test("compiledProvenance without a body size leaves bodyTokens absent instead of zero", () => {
 const p = compiledProvenance(`---\non: result\nmatch: text~x\ndo: inject\n---\nHint.\n\n<!-- reflex: compiled skill=s sha256=${"ab".repeat(32)} -->\n`);
 expect(p).toBeDefined();
 expect(p!.bodyTokens).toBeUndefined();
});

const DIGEST = "cd".repeat(32);
const ruleWith = (tail: string): string => `---\non: result\nmatch: text~x\ndo: inject\n---\nHint.\n${tail}`;
const FOOTER = `<!-- reflex: compiled skill=pr-gate sha256=${DIGEST} body-tokens=1200 -->`;

test("compiledProvenance is trailing-only: the footer followed by any further content is not provenance", () => {
 expect(compiledProvenance(ruleWith(`\n${FOOTER}\n\n\n`))).toBeDefined(); // trailing blank lines are fine
 expect(compiledProvenance(ruleWith(`\n${FOOTER}\nMore body after the footer.\n`))).toBeUndefined();
 expect(compiledProvenance(ruleWith(`\n${FOOTER}\n\n## next\n`))).toBeUndefined();
});

test("compiledProvenance ignores a footer quoted inside the body", () => {
 expect(compiledProvenance(ruleWith(`Quote: ${FOOTER}\nand then the real text.\n`))).toBeUndefined();
 expect(compiledProvenance(ruleWith(`\`\`\`\n${FOOTER}\n\`\`\`\nAfter the fence.\n`))).toBeUndefined();
 expect(compiledProvenance(ruleWith(`\n> ${FOOTER}\n`))).toBeUndefined(); // block-quoted line is not the footer line
 expect(compiledProvenance(ruleWith(`\ntext ${FOOTER}\n`))).toBeUndefined(); // the footer must be the whole line
});

test("compiledProvenance rejects a malformed source digest", () => {
 for (const bad of ["ab".repeat(31), "ab".repeat(33), "zz".repeat(32), ""]) {
  expect(compiledProvenance(ruleWith(`\n<!-- reflex: compiled skill=pr-gate sha256=${bad} body-tokens=1200 -->\n`))).toBeUndefined();
 }
});

test("compiledProvenance rejects a malformed body-token value instead of guessing a number", () => {
 for (const bad of ["12x", "-5", "1.5", "1e3", "", "NaN"]) {
  expect(compiledProvenance(ruleWith(`\n<!-- reflex: compiled skill=pr-gate sha256=${DIGEST} body-tokens=${bad} -->\n`))).toBeUndefined();
 }
});

const read = (session: string, path: string, at = 5): LogRow => ({ ts: at, kind: "tool", tool: "read", path, call: `r-${session}`, session });

test("flowTokenEstimate multiplies the displaced body by distinct sessions that ran the current flow without reading its skill, and labels it an estimate", () => {
 const rows: LogRow[] = [
  flow("pack/gate", "start", 1, "a"), flow("pack/gate", "start", 1, "b"), flow("pack/gate", "start", 1, "c"), flow("pack/gate", "start", 1, "d"),
  flow("pack/gate", "reentry", 2, "a"), flow("pack/gate", "start", 2, "a"), // same session twice: one session
  flow("pack/gate", "start", 3, "e", "h-old"), // another revision: not this compiled form
  read("c", "C:\\Users\\x\\.omp\\skills\\pr-gate\\SKILL.md"), // c read the skill: not displaced
  read("d", "skill://other-skill"), // an unrelated read does not disqualify d
 ];
 const [e] = flowTokenEstimate(rows, [{ flow: "pack/gate", hash: "h1", provenance: { skill: "pr-gate", sha256: "ab".repeat(32), bodyTokens: 1_200 } }]);
 expect(e!.sessions).toBe(3); // a, b, d
 expect(e!.tokens).toBe(3_600);
 expect(e!.label).toMatch(/estimate/i);
 expect(e!.label).toMatch(/counterfactual|not measured/i);
 expect(e!.label).not.toMatch(/\bsaved\b|\bsavings?\b/i);
});

test("flowTokenEstimate has no number without provenance or without a body size, and never reports it as zero", () => {
 const rows = [flow("pack/gate", "start", 1, "a")];
 for (const provenance of [undefined, { skill: "pr-gate", sha256: "ab".repeat(32) }]) {
  const [e] = flowTokenEstimate(rows, [{ flow: "pack/gate", hash: "h1", provenance }]);
  expect(e!.tokens).toBeUndefined();
  expect(e!.sessions).toBe(1);
  expect(e!.label).toMatch(/estimate/i);
 }
});

// ---- trace links: harvest → admission → live outcome ---------------------------------------

const KEY = "proj123abc456";
const MINED = renderLearned({ on: "result", field: "text", source: "Error: missing", body: "Use the supported API.", ts: Date.UTC(2026, 9, 1), tool: "bash", sig: "missing" }, KEY);
const OTHER = renderLearned({ on: "result", field: "text", source: "Error: gone", body: "Use the other API.", ts: Date.UTC(2026, 9, 2), tool: "bash", sig: "gone" }, KEY);
const HAND = "---\non: result\nmatch: text~Error: hand\ndo: inject\nstate: shadow\n---\nHand written hint.\n";

/** One scored episode: fail, fire (arm), retry that recovers or exhausts the window. */
const episode = (session: string, hash: string, arm: "treated" | "control", recovers: boolean, at: number): LogRow[] => [
 { ts: at, kind: "tool", tool: "bash", command: "uv inspect.py", call: `${session}-c1`, session },
 { ts: at + 1, kind: "result", tool: "bash", text: "Error: missing", error: true, call: `${session}-c1`, session },
 fire("lesson", hash, at + 2, session, { call: `${session}-c1`, shadow: arm === "control", delivered: arm === "treated", ...(arm === "control" ? { holdout: true } : {}) }),
 ...(recovers
  ? [
   { ts: at + 3, kind: "tool", tool: "bash", command: "uv inspect.py --supported", call: `${session}-c2`, session } as LogRow,
   { ts: at + 4, kind: "result", tool: "bash", text: "ok", error: false, call: `${session}-c2`, session } as LogRow,
  ]
  : [2, 3, 4].flatMap((i): LogRow[] => [
   { ts: at + i, kind: "tool", tool: "bash", command: "uv inspect.py", call: `${session}-c${i}`, session },
   { ts: at + i, kind: "result", tool: "bash", text: "Error: missing", error: true, call: `${session}-c${i}`, session },
  ])),
];
const measured = (hash: string): LogRow[] => [
 ...episode("t1", hash, "treated", true, 100), ...episode("t2", hash, "treated", true, 200),
 ...episode("c1", hash, "control", true, 300), ...episode("c2", hash, "control", false, 400),
];
const config = { ...DEFAULT_CONFIG, outcomeMinSamples: 2 };
const link = (id: string, links: ReturnType<typeof traceLinks>) => links.find((l) => l.id === id)!;

test("traceLinks joins a mined, trusted rule to its harvest provenance, its admission and its measured outcome by the file's own hash", () => {
 const links = traceLinks({ files: [{ id: "mined", content: MINED, trusted: true }], rows: measured(sha256(MINED)), config });
 const l = link("mined", links);
 expect(l.hash).toBe(sha256(MINED));
 expect(l.harvest.status).toBe("present");
 expect(JSON.stringify(l.harvest)).toContain("missing"); // the mined signature from the footer
 expect(l.admission.status).toBe("present");
 expect(l.outcome.status).toBe("present");
 expect(JSON.stringify(l.outcome)).toMatch(/2\/2|2.{0,6}2/); // treated arm
});

test("fire activity alone is activity, never an outcome", () => {
 const rows = [fire("lesson", sha256(OTHER), 10, "f1"), fire("lesson", sha256(OTHER), 11, "f2")]; // no call, no tool/result rows
 const l = link("other", traceLinks({ files: [{ id: "other", content: OTHER, trusted: true }], rows, config }));
 expect(l.fires).toBe(2);
 expect(l.outcome.status).toBe("absent");
});

test("a rule below the sample minimum has an absent outcome while its fires are still counted", () => {
 const rows = [...episode("t1", sha256(MINED), "treated", true, 100)]; // 1 treated, 0 control, min 2
 const l = link("mined", traceLinks({ files: [{ id: "mined", content: MINED, trusted: true }], rows, config }));
 expect(l.fires).toBe(1);
 expect(l.outcome.status).toBe("absent");
});

test("an untrusted rule is not admitted and the rows that share its hash are not presented as its outcome", () => {
 const l = link("mined", traceLinks({ files: [{ id: "mined", content: MINED, trusted: false }], rows: measured(sha256(MINED)), config }));
 expect(l.harvest.status).toBe("present");
 expect(l.admission.status).toBe("absent");
 expect(l.outcome.status).toBe("absent");
});

test("a hand-written rule has no harvest provenance but can still be admitted and measured", () => {
 const l = link("hand", traceLinks({ files: [{ id: "hand", content: HAND, trusted: true }], rows: measured(sha256(HAND)), config }));
 expect(l.harvest.status).toBe("absent");
 expect(l.admission.status).toBe("present");
 expect(l.outcome.status).toBe("present");
});

test("a valid compiled footer is not an admission credential: an untrusted compiled rule stays unadmitted with no outcome", () => {
 const compiled = `${HAND}\n${FOOTER}\n`;
 const l = link("compiled", traceLinks({ files: [{ id: "compiled", content: compiled, trusted: false }], rows: measured(sha256(compiled)), config }));
 expect(l.admission.status).toBe("absent");
 expect(l.outcome.status).toBe("absent");
});

test("each rule's trace uses only its own hash, so another rule's episodes never fill the gap", () => {
 const links = traceLinks({
  files: [{ id: "mined", content: MINED, trusted: true }, { id: "other", content: OTHER, trusted: true }],
  rows: measured(sha256(MINED)),
  config,
 });
 expect(link("mined", links).outcome.status).toBe("present");
 expect(link("other", links).outcome.status).toBe("absent");
 expect(link("other", links).fires).toBe(0);
});

// ---- ReviewC1FlowReporting regressions (expected red until the three defects are fixed) --------------

/** Skill reads that name the skill WITHOUT a leading slash: relative paths and shell command forms. */
const relativeReads: { name: string; row: (session: string) => LogRow }[] = [
 { name: "a relative forward-slash path pr-gate/SKILL.md", row: (s) => read(s, "pr-gate/SKILL.md") },
 { name: "a relative backslash path pr-gate\\SKILL.md", row: (s) => read(s, "pr-gate\\SKILL.md") },
 { name: "the command form `cat pr-gate/SKILL.md`", row: (s) => ({ ts: 5, kind: "tool", tool: "bash", command: "cat pr-gate/SKILL.md", call: `b-${s}`, session: s }) },
];

for (const { name, row } of relativeReads) {
 test(`flowTokenEstimate: a session that read the skill through ${name} is not eligible`, () => {
  const rows: LogRow[] = [
   flow("pack/gate", "start", 1, "eligible"), flow("pack/gate", "start", 1, "reader"),
   flow("pack/gate", "start", 1, "lookalike"),
   row("reader"),
   read("lookalike", "my-pr-gate/SKILL.md"), // another skill whose name merely ends the same: stays eligible
  ];
  const [e] = flowTokenEstimate(rows, [{ flow: "pack/gate", hash: "h1", provenance: { skill: "pr-gate", sha256: "ab".repeat(32), bodyTokens: 1_200 } }]);
  expect(e!.sessions).toBe(2); // eligible + lookalike, never the reader
  expect(e!.tokens).toBe(2_400);
 });
}

test("flowTokenEstimate: relative and command reads are all ineligible together while an unrelated read is not", () => {
 const rows: LogRow[] = [
  ...["a", "b", "c", "d", "e"].map((s) => flow("pack/gate", "start", 1, s)),
  relativeReads[0]!.row("b"), relativeReads[1]!.row("c"), relativeReads[2]!.row("d"),
  { ts: 5, kind: "tool", tool: "bash", command: "cat docs/readme.md", call: "x", session: "e" },
 ];
 const [e] = flowTokenEstimate(rows, [{ flow: "pack/gate", hash: "h1", provenance: { skill: "pr-gate", sha256: "ab".repeat(32), bodyTokens: 1_000 } }]);
 expect(e!.sessions).toBe(2); // a and e
 expect(e!.tokens).toBe(2_000);
});

// trace fires are worktree-attributed exactly like the outcomes: normalized `root`, sibling and rootless rows excluded
const OWN = "C:\\work\\app";
const OWN_ARG = "C:/work/app/"; // same worktree, other slash form and a trailing separator
const SIBLING = "C:/work/sibling";
const tag = (rows: LogRow[], root: string): LogRow[] => rows.map((r) => ({ ...r, root }) as LogRow);
const strayFires = (hash: string): LogRow[] => [
 ...[1, 2, 3].map((i) => fire("lesson", hash, 9_000 + i, `sib${i}`, { root: SIBLING })),
 ...[1, 2].map((i) => fire("lesson", hash, 9_100 + i, `loose${i}`)), // rootless legacy rows
];

test("traceLinks with a root counts only that worktree's fires: sibling-worktree and rootless rows are excluded, outcomes still score", () => {
 const hash = sha256(MINED);
 const own = tag(measured(hash), OWN); // 4 fires: 2 treated + 2 control episodes
 const l = link("mined", traceLinks({ files: [{ id: "mined", content: MINED, trusted: true }], rows: [...own, ...strayFires(hash)], config, root: OWN_ARG }));
 expect(l.fires).toBe(4);
 expect(l.outcome.status).toBe("present");
 expect(l.outcome.treated).toBe("2/2");
 expect(l.outcome.control).toBe("1/2");
});

test("traceLinks with a root and only sibling or rootless fires has no fires and no outcome", () => {
 const hash = sha256(MINED);
 const l = link("mined", traceLinks({ files: [{ id: "mined", content: MINED, trusted: true }], rows: [...strayFires(hash), ...tag(measured(hash), SIBLING)], config, root: OWN_ARG }));
 expect(l.fires).toBe(0);
 expect(l.outcome.status).toBe("absent");
});

test("traceLinks without a root keeps the unscoped shared-home / harness behaviour: every fire counts", () => {
 const hash = sha256(MINED);
 const own = tag(measured(hash), OWN);
 const l = link("mined", traceLinks({ files: [{ id: "mined", content: MINED, trusted: true }], rows: [...own, ...strayFires(hash)], config }));
 expect(l.fires).toBe(4 + 3 + 2); // own + sibling + rootless
 expect(l.outcome.status).toBe("present"); // the stray fires have no measurable episode and do not disturb the arms
 expect(l.outcome.treated).toBe("2/2");
});

// fenced code: a footer inside a fence that never closes is quoted text, not the file's last line of metadata
const ruleWithTail = (tail: string): string => `---\non: result\nmatch: text~x\ndo: inject\n---\nHint.\n${tail}`;
const FENCE_FOOTER = `<!-- reflex: compiled skill=pr-gate sha256=${"cd".repeat(32)} body-tokens=1200 -->`;

test("compiledProvenance rejects a footer inside an unclosed backtick fence", () => {
 for (const fence of ["```", "````", "```text"]) {
  expect([fence, compiledProvenance(ruleWithTail(`\n${fence}\n${FENCE_FOOTER}\n`))]).toEqual([fence, undefined]);
 }
});

test("compiledProvenance rejects a footer inside an unclosed tilde fence", () => {
 for (const fence of ["~~~", "~~~~", "~~~md"]) {
  expect([fence, compiledProvenance(ruleWithTail(`\n${fence}\n${FENCE_FOOTER}\n`))]).toEqual([fence, undefined]);
 }
});

test("compiledProvenance still accepts a footer that follows a properly closed fence", () => {
 expect(compiledProvenance(ruleWithTail(`\n\`\`\`\ncode\n\`\`\`\n\n${FENCE_FOOTER}\n`))).toBeDefined();
 expect(compiledProvenance(ruleWithTail(`\n~~~\ncode\n~~~\n\n${FENCE_FOOTER}\n`))).toBeDefined();
 // a fence is closed only by the same character with at least the opening length
 expect(compiledProvenance(ruleWithTail(`\n\`\`\`\`\ncode\n\`\`\`\n${FENCE_FOOTER}\n`))).toBeUndefined();
});

// ---- C1/B10 stacked footers: a normal learned footer followed by a valid compiled footer ---------------
// The loader strips the trailing compiled footer first, then parses the remaining learned footer, so the rule loads as
// learned. The dashboard must read the same stack: harvest comes from the learned footer UNDER the compiled one.
const STACK_COMPILED = `<!-- reflex: compiled skill=pr-gate sha256=${"cd".repeat(32)} body-tokens=1200 -->`;
const STACKED = `${MINED}${STACK_COMPILED}\n`; // renderLearned ends with "<learned footer>\n"
const stackedBody = (): string => "Use the supported API.";

test("a learned footer followed by a compiled footer loads as learned and delivers a body with neither footer", () => {
 const r = parseReflex(STACKED, "stacked.md", "project");
 expect("message" in r).toBe(false);
 if ("message" in r) return;
 expect(r.learned).toBe(true);
 expect(r.body).toBe(stackedBody());
 expect(r.body).not.toMatch(/reflex: (learned|compiled)/);
 expect(r.hash).toBe(sha256(STACKED)); // identity stays over the exact stored bytes
});

test("stacked footers: compiled provenance is recognized from the trailing compiled footer", () => {
 expect(compiledProvenance(STACKED)).toEqual({ skill: "pr-gate", sha256: "cd".repeat(32), bodyTokens: 1_200 });
});

test("traceLinks reports harvest present from the learned footer beneath a trailing compiled footer", () => {
 const l = link("stacked", traceLinks({ files: [{ id: "stacked", content: STACKED, trusted: true }], rows: measured(sha256(STACKED)), config }));
 expect(l.harvest.status).toBe("present");
 expect(JSON.stringify(l.harvest)).toContain("missing"); // the mined signature from the learned footer, not the compiled line
 expect(l.admission.status).toBe("present");
 expect(l.outcome.status).toBe("present");
});

test("the stacked file's harvest matches the same file without the compiled footer", () => {
 const plain = link("p", traceLinks({ files: [{ id: "p", content: MINED, trusted: true }], rows: [], config }));
 const stacked = link("s", traceLinks({ files: [{ id: "s", content: STACKED, trusted: true }], rows: [], config }));
 expect(stacked.harvest).toEqual(plain.harvest);
});

test("a compiled footer over a file with NO learned footer still has harvest absent", () => {
 const l = link("h", traceLinks({ files: [{ id: "h", content: `${HAND}\n${STACK_COMPILED}\n`, trusted: true }], rows: [], config }));
 expect(l.harvest.status).toBe("absent");
});

test("a compiled footer that is NOT trailing does not expose the learned footer beneath it", () => {
 const content = `${MINED}${STACK_COMPILED}\nMore text.\n`; // the compiled line is no longer the last line: neither footer is metadata
 const l = link("n", traceLinks({ files: [{ id: "n", content, trusted: true }], rows: [], config }));
 expect(l.harvest.status).toBe("absent");
 expect(compiledProvenance(content)).toBeUndefined();
});

// ---- flow-run reporting (13a): per flow and revision hash, counted per activation -----------------------

const fr = (event: string, at: number, over: Partial<Extract<LogRow, { kind: "flow" }>> = {}): LogRow =>
 ({ ts: at, kind: "flow", flow: "pack/flow", hash: "h1", event, ...over }) as LogRow;

test("flowRunStats counts activations (start + reentry) and per-run outcomes per revision hash, not per session", () => {
 const rows = [
  fr("start", 1, { session: "a" }), fr("step", 2, { session: "a", step: "census" }), fr("done", 3, { session: "a", step: "fin" }),
  fr("reentry", 4, { session: "b" }), // same activation sequence, different writer session
  fr("block", 5, { session: "b", step: "census", reason: "stop at a non-terminal step", delivered: true }),
  fr("block", 6, { session: "b", step: "census", reason: "stop at a non-terminal step" }),
  fr("reentry", 7, { session: "c" }), fr("stuck", 8, { session: "c", step: "census", reason: "3 refused stops without progress" }),
  fr("reentry", 9, { session: "d" }), fr("brake", 10, { session: "d", step: "census", reason: "maxStopBlocks 5 reached" }),
  fr("reentry", 11, { session: "d" }), fr("block", 12, { session: "d", step: "census", reason: "fact-producing call in flight" }),
  fr("start", 13, { session: "e", hash: "h2" }), fr("done", 14, { session: "e", step: "fin" }),
 ];
 const stats = flowRunStats(rows);
 expect(stats).toHaveLength(2);
 expect(stats[0]).toMatchObject({ flow: "pack/flow", hash: "h1", activations: 5, doneRuns: 1, stuckRuns: 1, brakeRuns: 1, stopBlocks: 2 });
 expect(stats.find((s) => s.hash === "h2")).toMatchObject({ activations: 1, doneRuns: 1, stuckRuns: 0, brakeRuns: 0 });
});

test("flowRunStats parses out-of-turn pairs from block and divergence reasons, counts divergences and rejects by reason", () => {
 const rows = [
  fr("start", 1),
  fr("block", 2, { step: "work", reason: 'act of step "answer" out of turn', delivered: true }),
  fr("divergence", 3, { step: "work", reason: 'act of step "answer" out of turn' }),
  fr("block", 4, { step: "work", reason: 'act of step "census" out of turn', delivered: true }),
  fr("divergence", 5, { step: "census", reason: "stop at a non-terminal step" }),
  fr("reject", 6, { reason: 'undeclared fact or value "ci=red"' }),
  fr("reject", 7, { reason: 'undeclared fact or value "ci=red"' }),
  fr("reject", 8, { reason: "active root stack cap" }),
 ];
 const s = flowRunStats(rows)[0]!;
 expect(s.turnBlocks).toBe(2);
 expect(s.divergences).toBe(2);
 expect(s.stopBlocks).toBe(0); // a shadow stop divergence is not a delivered refusal
 expect(s.turns).toEqual([
  { label: "work <- answer", count: 2 },
  { label: "work <- census", count: 1 },
 ]);
 expect(s.rejects).toEqual([
  { label: 'undeclared fact or value "ci=red"', count: 2 },
  { label: "active root stack cap", count: 1 },
 ]);
});

test("flowRunStats derives wait/user endings from the activation's LAST step row only, and ignores rows before any activation", () => {
 const rows = [
  fr("step", 1, { step: "stray" }), // before this flow's first activation: belongs to no run
  fr("start", 2),
  fr("step", 3, { step: "idle", terminal: "wait" }),
  fr("reentry", 4),
  fr("step", 5, { step: "idle", disposition: "Yield" }),
  fr("step", 6, { step: "census" }), // a later plain step: the run moved on, it did not park
 ];
 const s = flowRunStats(rows)[0]!;
 expect(s.activations).toBe(2);
 expect(s.waitUserRuns).toBe(1);
});

test("flowRunStats over rows with no flow activation returns no entries", () => {
 expect(flowRunStats([fire("lesson", "h", 1, "a"), fr("step", 2)])).toEqual([]);
});

test("flowRunReportLines renders one block per revision with per-activation rates and top-three label lists", () => {
 expect(flowRunReportLines([])).toEqual(["flow runs: no flow activity"]);
 const rows = [
  fr("start", 1),
  fr("reject", 2, { reason: "b" }), fr("reject", 3, { reason: "a" }), fr("reject", 4, { reason: "d" }), fr("reject", 5, { reason: "c" }),
  fr("block", 6, { step: "work", reason: 'act of step "answer" out of turn' }),
 ];
 const lines = flowRunReportLines(flowRunStats(rows));
 expect(lines[0]).toBe("flow runs (per flow and revision hash; every rate is per activation):");
 expect(lines[1]).toContain("pack/flow h1 — activations 1, done 0 (0%)");
 expect(lines[2]).toContain("stop refusals 0 (0.00/run), out-of-turn blocks 1 (1.00/run)");
 expect(lines[3]).toContain("+1 more"); // four reject reasons: the top three plus an overflow count
});
