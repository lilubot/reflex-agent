import { afterAll, expect, test } from "bun:test";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkG2Readiness, type G2Readiness } from "../../../scripts/compile/g2-readiness";
import { analyzeShadowWindow } from "../../../scripts/shadow-analyzer";
import { cleanDirs, fixture, sha, type Cand, type Ctx, type Row, type Fx, type Input } from "../shadow-analyzer-fixture";

afterAll(cleanDirs);

interface TestInput {
 schema: number;
 weekDefinition: string;
 candidates: {
  skill: string; source: { member: string; sha256: string }; artifacts: {
   kind: string; member: string; emittedSha256: string; sourceLines: Record<string, number[]>;
  }[];
  pointerBudgetChars?: number;
 }[];
 shadow: Input;
}
interface TestCase { fx: Fx; input: TestInput }

// Synthetic evidence only. These receipts exercise the checker; they never start or satisfy a real week.
function setup(rows?: (c: Ctx) => Row[]): TestCase {
 const sources = ["sa", "sb", "sc", "sd", "se"].map((id) => ({
  id, text: `Run ${id}.\r\nFinish ${id}.\r\n`,
 }));
 const flows: Cand[] = sources.slice(0, 3).map(({ id, text }) => {
  const bytes = Buffer.from(`---\nflow: 1\nstart: prompt text~begin ${id}\nstate: shadow\n---\n## facts\nx: done\n\n## work\nwhen: x=?\nact: command~^tool ${id}$\nok: => x=done\nRun the tool.\n\n## done\nwhen: x=done\nterminal: done\nFinished.\n\n<!-- reflex: compiled skill=${id} sha256=${sha(text)} body-tokens=4 -->\n`);
  return { id, key: `pack/${id}`, bytes, hash: sha(bytes) };
 });
 const fx = fixture({ flows, ...(rows ? { rows } : {}) });
 const candidates = sources.map(({ id, text }, i) => {
  writeFileSync(join(fx.dir, `${id}.txt`), text);
  return {
   skill: id, source: { member: `${id}.txt`, sha256: sha(text) },
   artifacts: i < 3 ? [{
    kind: "flow", member: `flows/${id}.md`, emittedSha256: flows[i]!.hash,
    sourceLines: { work: [1, 1], done: [2, 2] }
   }] : [],
  };
 });
 return { fx, input: { schema: 1, weekDefinition: "168-continuous-hours", candidates, shadow: fx.input } };
}

function rewrite(f: TestCase, change: (text: string) => string) {
 const a = f.input.candidates[0]!.artifacts[0]!;
 const path = join(f.fx.dir, a.member);
 writeFileSync(path, change(readFileSync(path, "utf8")));
 a.emittedSha256 = sha(readFileSync(path));
 // Keep independent SI-1 enrollment unchanged: candidate rejection cannot disappear into a resealed clean window.
}

const defects = (r: G2Readiness) => r.defects.map((d) => d.code);
const problems = (r: G2Readiness) => r.candidates.flatMap((c) => c.problems);

test("five frozen sources with three valid unchanged flows are only eligible for owner review", () => {
 const { input } = setup();
 const r = checkG2Readiness(input);
 expect(r.status).toBe("ELIGIBLE_FOR_OWNER_DECISION");
 expect(r.validWithoutEdits).toBe(3);
 expect(r.gatePassed).toBe(false);
 expect(r.defects).toEqual([]);
 expect(r.shadow.prerequisites.elapsed).toBe("met");
});

test("the denominator is exactly five distinct source identities, not three successes", () => {
 for (const change of [
  (x: TestInput) => { x.candidates.pop(); },
  (x: TestInput) => { x.candidates[4] = x.candidates[3]!; },
  (x: TestInput) => { x.candidates[4]!.source = x.candidates[3]!.source; },
 ]) {
  const { input } = setup();
  change(input);
  expect(checkG2Readiness(input).status).toBe("INCOMPLETE");
 }
});

test("hand-editing output loses compilation credit even when the deployed SI-1 pin is updated", () => {
 const f = setup();
 const a = f.input.candidates[0]!.artifacts[0]!;
 const path = join(f.fx.dir, a.member);
 writeFileSync(path, `${readFileSync(path, "utf8")}\n`);
 f.input.shadow.prereg.flows[0]!.sha256 = sha(readFileSync(path));
 const r = checkG2Readiness(f.input);
 expect(r.validWithoutEdits).toBe(2);
 expect(problems(r)).toContain("artifact-hash-mismatch");
 expect(r.status).toBe("INCOMPLETE");
});

test("raw-byte source pins preserve CRLF and reject changed source or forged provenance", () => {
 const f = setup();
 writeFileSync(join(f.fx.dir, "sa.txt"), "Run sa.\nFinish sa.\n");
 expect(problems(checkG2Readiness(f.input))).toContain("source-hash-mismatch");
 const g = setup();
 rewrite(g, (s) => s.replace(`sha256=${g.input.candidates[0]!.source.sha256}`, `sha256=${"0".repeat(64)}`));
 expect(problems(checkG2Readiness(g.input))).toContain("provenance-mismatch");
});

test("an SI-1 shadow header is not proof of a valid compiled flow", () => {
 const f = setup();
 rewrite(f, (s) => s.replace("ok: => x=done", "ok: => x=missing"));
 const r = checkG2Readiness(f.input);
 expect(r.validWithoutEdits).toBe(2);
 expect(problems(r)).toContain("flow-invalid");
 const g = setup();
 rewrite(g, (s) => s.replace("when: x=done", "when: x=?"));
 expect(problems(checkG2Readiness(g.input))).toContain("flow-check-errors");
});

test.each([
 ["active", (s: string) => s.replace("state: shadow", "state: active"), "artifact-not-shadow"],
 ["machine path", (s: string) => s.replace("Run the tool.", "Read C:/Users/example/private.txt."), "machine-path"],
 ["credential", (s: string) => s.replace("Run the tool.", "Use Bearer abcdefghijklmnop."), "secret"],
 ["body cap", (s: string) => s.replace("Run the tool.", "x".repeat(401)), "flow-invalid"],
] as const)("rejects compiled %s evidence", (_name, change, code) => {
 const f = setup();
 rewrite(f, change);
 expect(problems(checkG2Readiness(f.input))).toContain(code);
 expect(checkG2Readiness(f.input).validWithoutEdits).toBe(2);
});

test("source-line provenance must cover actual steps and stay within the source", () => {
 for (const lines of [{ work: [0, 1], done: [2, 2] }, { work: [1, 1], done: [2, 99] }, { invented: [1, 1], done: [2, 2] }]) {
  const f = setup();
  Object.assign(f.input.candidates[0]!.artifacts[0]!, { sourceLines: lines });
  expect(problems(checkG2Readiness(f.input))).toContain("source-lines-invalid");
 }
});

test("binding requires the entire admitted cohort, not an unrelated clean window", () => {
 const f = setup();
 f.input.shadow.prereg.flows[0]!.flow = "pack/unrelated";
 expect(defects(checkG2Readiness(f.input))).toContain("shadow-cohort-mismatch");
 const g = setup();
 g.input.shadow.prereg.flows.pop();
 g.input.shadow.prereg.cohort.minAdmitted = 2;
 expect(defects(checkG2Readiness(g.input))).toContain("shadow-cohort-mismatch");
});

test("all emitted injects are inspected; a valid flow cannot hide an active sibling rule", () => {
 const f = setup();
 const c = f.input.candidates[0]!;
 const rule = `---\non: result\nmatch: text~ready\ndo: inject\nstate: active\n---\nCheck the result.\n\n<!-- reflex: compiled skill=sa sha256=${c.source.sha256} body-tokens=4 -->\n`;
 writeFileSync(join(f.fx.dir, "rule.md"), rule);
 c.artifacts.push({ kind: "rule", member: "rule.md", emittedSha256: sha(rule), sourceLines: { work: [1, 1], done: [2, 2] } });
 expect(problems(checkG2Readiness(f.input))).toContain("artifact-not-shadow");
 expect(checkG2Readiness(f.input).validWithoutEdits).toBe(2);
});

test.each([
 ["inject", "Check the result.", null],
 ["block", "Check the result.", "rule-not-inject"],
 ["inject", "x".repeat(401), "rule-body-too-long"],
] as const)("shadow sibling rule %s stays within the inject-only/body contract", (action, body, problem) => {
 const f = setup();
 const c = f.input.candidates[0]!;
 const rule = `---\non: tool\nmatch: command~ready\ndo: ${action}\nstate: shadow\n---\n${body}\n\n<!-- reflex: compiled skill=sa sha256=${c.source.sha256} body-tokens=4 -->\n`;
 writeFileSync(join(f.fx.dir, "rule.md"), rule);
 c.artifacts.push({ kind: "rule", member: "rule.md", emittedSha256: sha(rule), sourceLines: { rule: [1, 2] } });
 const r = checkG2Readiness(f.input);
 if (problem === null) {
  expect(r.status).toBe("ELIGIBLE_FOR_OWNER_DECISION");
  expect(r.validWithoutEdits).toBe(3);
 } else {
  expect(problems(r)).toContain(problem);
  expect(r.validWithoutEdits).toBe(2);
 }
});

test("missing receipts or a short, substituted week cannot be promoted by a clean log", () => {
 const f = setup();
 f.input.shadow.snapshot.receipts = { t0: null, t1: null };
 expect(checkG2Readiness(f.input).status).toBe("INCOMPLETE");
 const g = setup();
 g.input.shadow.prereg.window.minMs = 1;
 expect(defects(checkG2Readiness(g.input))).toContain("week-not-frozen");
 const h = setup();
 h.input.weekDefinition = "seven-active-minutes";
 expect(defects(checkG2Readiness(h.input))).toContain("week-not-frozen");
});

test("WRONG and unresolved reviews retain SI-1 precedence even with missing compile evidence", () => {
 const f = setup((c) => [
  ...["sa", "sb", "sc"].map((id, i) => c.fl("s1", i + 1, id, "start")),
  c.stop("s1", 5), c.fl("s1", 5, "sa", "divergence", { step: "work", reason: "stop at a non-terminal step" }),
 ]);
 expect(checkG2Readiness(f.input).status).toBe("UNDECIDABLE");
 const ep = analyzeShadowWindow(f.input.shadow).episodes[0]!;
 f.input.shadow.reviews = [{ episode: ep.id, attempts: ep.attempts, decision: "WRONG" }];
 f.input.candidates.pop();
 const r = checkG2Readiness(f.input);
 expect(r.status).toBe("NOT_CLEAN");
 expect(defects(r)).toContain("candidate-count");
});

test("evidence traversal, links, directories and oversized files never count as compiled sources", () => {
 for (const member of ["../outside", "flows", "C:/outside/source.md"]) {
  const f = setup();
  f.input.candidates[0]!.source.member = member;
  expect(checkG2Readiness(f.input).validWithoutEdits).toBe(2);
 }
 const f = setup();
 writeFileSync(join(f.fx.dir, "big.txt"), Buffer.alloc(256 * 1024 + 1));
 f.input.candidates[0]!.source.member = "big.txt";
 expect(problems(checkG2Readiness(f.input))).toContain("source-unreadable");
 const g = setup();
 symlinkSync(join(g.fx.dir, "flows"), join(g.fx.dir, "linked"), "junction");
 g.input.candidates[0]!.artifacts[0]!.member = "linked/sa.md";
 expect(problems(checkG2Readiness(g.input))).toContain("artifact-unreadable");
});

test.each([[null], [[]], [{}], [{ schema: 1, candidates: [null], shadow: {} }]])("malformed readiness evidence fails closed: %j", (input) => {
 const r = checkG2Readiness(input);
 expect(r.status).toBe("INCOMPLETE");
 expect(r.gatePassed).toBe(false);
});

test("schema 2 accepts multi-flow Director pack, block/ask rules, and thin pointer", () => {
 const sources = ["sa", "sb", "sc", "sd", "se"].map((id) => ({
  id, text: `Run ${id}.\r\nFinish ${id}.\r\n`,
 }));
 const childFlow = `---\nflow: 1\nstart: parent\nstate: shadow\n---\n## facts\ny: ok\n\n## fin\nwhen: y=ok\nterminal: done\nChild done.\n\n## prep\nwhen: y=?\nact: command~^prep$\nok: => y=ok\nPrep.\n\n<!-- reflex: compiled skill=sa sha256=${sha(sources[0]!.text)} body-tokens=4 -->\n`;
 const rootFlow = `---\nflow: 1\nstart: prompt text~begin sa\nstate: shadow\n---\n## facts\nx: done\n\n## done\nwhen: x=done\nterminal: done\nFinished.\n\n## work\nwhen: sa-child=done, x=?\nact: command~^tool sa$\nok: => x=done\nRun the tool.\n\n## run-child\nwhen: sa-child=?\nrun: pack/sa-child\nRun child.\n\n<!-- reflex: compiled skill=sa sha256=${sha(sources[0]!.text)} body-tokens=4 -->\n`;

 const flows: Cand[] = [
  { id: "sa", key: "pack/sa", bytes: Buffer.from(rootFlow), hash: sha(rootFlow) },
  { id: "sa-child", key: "pack/sa-child", bytes: Buffer.from(childFlow), hash: sha(childFlow) },
  ...sources.slice(1, 3).map(({ id, text }) => {
   const bytes = Buffer.from(`---\nflow: 1\nstart: prompt text~begin ${id}\nstate: shadow\n---\n## facts\nx: done\n\n## work\nwhen: x=?\nact: command~^tool ${id}$\nok: => x=done\nRun the tool.\n\n## done\nwhen: x=done\nterminal: done\nFinished.\n\n<!-- reflex: compiled skill=${id} sha256=${sha(text)} body-tokens=4 -->\n`);
   return { id, key: `pack/${id}`, bytes, hash: sha(bytes) };
  }),
 ];
 const fx = fixture({ flows, rows: (c) => ["sa", "sa-child", "sb", "sc"].map((id, i) => c.fl("s1", i + 1, id, "start")) });
 const cands: TestInput["candidates"] = sources.map(({ id, text }, i) => {
  writeFileSync(join(fx.dir, `${id}.txt`), text);
  if (i === 0) {
   return {
    skill: id, source: { member: `${id}.txt`, sha256: sha(text) },
    artifacts: [
     { kind: "flow", member: "flows/sa.md", emittedSha256: sha(rootFlow), sourceLines: { done: [2, 2], work: [1, 1], "run-child": [1, 1] } as Record<string, number[]> },
     { kind: "flow", member: "flows/sa-child.md", emittedSha256: sha(childFlow), sourceLines: { fin: [2, 2], prep: [1, 1] } as Record<string, number[]> },
    ],
   };
  }
  return {
   skill: id, source: { member: `${id}.txt`, sha256: sha(text) },
   artifacts: i < 3 ? [{ kind: "flow", member: `flows/${id}.md`, emittedSha256: flows[i + 1]!.hash, sourceLines: { work: [1, 1], done: [2, 2] } }] : [],
  };
 });

 const blockRule = `---\non: tool\nmatch: command~^bad$\nwhen: flow:pack/sa#work\ndo: block\nstate: shadow\n---\nBlocked.\n\n<!-- reflex: compiled skill=sa sha256=${sha(sources[0]!.text)} body-tokens=4 -->\n`;
 const askRule = `---\non: tool\nmatch: command~^risky$\nwhen: flow:pack/sa-child#prep\ndo: ask\nstate: shadow\n---\nConfirm?\n\n<!-- reflex: compiled skill=sa sha256=${sha(sources[0]!.text)} body-tokens=4 -->\n`;
 const ptr = `---\nname: sa\ndescription: Skill sa.\n---\n\nCompiled pack \`pack/sa\`.\n\n<!-- reflex: compiled skill=sa sha256=${sha(sources[0]!.text)} body-tokens=4 -->\n`;

 writeFileSync(join(fx.dir, "block.md"), blockRule);
 writeFileSync(join(fx.dir, "ask.md"), askRule);
 writeFileSync(join(fx.dir, "SKILL.md"), ptr);
 cands[0]!.artifacts.push(
  { kind: "rule", member: "block.md", emittedSha256: sha(blockRule), sourceLines: { rule: [1, 2] } },
  { kind: "rule", member: "ask.md", emittedSha256: sha(askRule), sourceLines: { rule: [1, 2] } },
  { kind: "pointer", member: "SKILL.md", emittedSha256: sha(ptr), sourceLines: { pointer: [1, 2] } },
 );

 const r = checkG2Readiness({ schema: 2, weekDefinition: "168-continuous-hours", candidates: cands, shadow: fx.input });
 expect(r.status).toBe("ELIGIBLE_FOR_OWNER_DECISION");
 expect(r.validWithoutEdits).toBe(3);
 expect(r.defects).toEqual([]);
 cands[0]!.pointerBudgetChars = ptr.split("\n---\n\n")[1]!.length;
 const exact = checkG2Readiness({ schema: 2, weekDefinition: "168-continuous-hours", candidates: cands, shadow: fx.input });
 expect(exact.candidates[0]?.problems).toEqual([]);
 cands[0]!.pointerBudgetChars--;
 const overflow = checkG2Readiness({ schema: 2, weekDefinition: "168-continuous-hours", candidates: cands, shadow: fx.input });
 expect(overflow.candidates[0]?.problems).toContain("pointer-budget-exceeded");
});

test("schema 2 rejects dangling when: flow: reference with flow-ref-missing and 0 flows with flow-required", () => {
 const f = setup();
 const c = f.input.candidates[0]!;
 const badRule = `---\non: tool\nmatch: command~^bad$\nwhen: flow:pack/sa#missing-step\ndo: block\nstate: shadow\n---\nBlocked.\n\n<!-- reflex: compiled skill=sa sha256=${c.source.sha256} body-tokens=4 -->\n`;
 writeFileSync(join(f.fx.dir, "bad.md"), badRule);
 c.artifacts.push({ kind: "rule", member: "bad.md", emittedSha256: sha(badRule), sourceLines: { rule: [1, 2] } });
 const r = checkG2Readiness({ ...f.input, schema: 2 });
 expect(problems(r)).toContain("flow-ref-missing");

 const g = setup();
 g.input.candidates[0]!.artifacts = [];
 const r2 = checkG2Readiness({ ...g.input, schema: 2 });
 expect(problems(r2)).toContain("flow-required");
});

test("schema 2 rejects missing/zero body-tokens, oversized pointer, and non-pack dangling when: flow:", () => {
 const fNoTokens = setup();
 rewrite(fNoTokens, (s) => s.replace(" body-tokens=4", ""));
 const rNoTokens = checkG2Readiness({ ...fNoTokens.input, schema: 2 });
 expect(problems(rNoTokens)).toContain("provenance-body-tokens-invalid");

 const fZeroTokens = setup();
 rewrite(fZeroTokens, (s) => s.replace("body-tokens=4", "body-tokens=0"));
 const rZeroTokens = checkG2Readiness({ ...fZeroTokens.input, schema: 2 });
 expect(problems(rZeroTokens)).toContain("provenance-body-tokens-invalid");

 const fBigPtr = setup();
 const cPtr = fBigPtr.input.candidates[0]!;
 const bigPtr = `---\nname: sa\ndescription: Skill sa.\n---\n\n${"x".repeat(1250)}\n\n<!-- reflex: compiled skill=sa sha256=${cPtr.source.sha256} body-tokens=4 -->\n`;
 writeFileSync(join(fBigPtr.fx.dir, "SKILL.md"), bigPtr);
 cPtr.artifacts.push({ kind: "pointer", member: "SKILL.md", emittedSha256: sha(bigPtr), sourceLines: { pointer: [1, 2] } });
 const rBigPtr = checkG2Readiness({ ...fBigPtr.input, schema: 2 });
 expect(problems(rBigPtr)).toContain("pointer-budget-exceeded");

 const fNonPack = setup();
 const cNonPack = fNonPack.input.candidates[0]!;
 const projRule = `---\non: tool\nmatch: command~^bad$\nwhen: flow:project/missing#step\ndo: block\nstate: shadow\n---\nBlocked.\n\n<!-- reflex: compiled skill=sa sha256=${cNonPack.source.sha256} body-tokens=4 -->\n`;
 writeFileSync(join(fNonPack.fx.dir, "proj-rule.md"), projRule);
 cNonPack.artifacts.push({ kind: "rule", member: "proj-rule.md", emittedSha256: sha(projRule), sourceLines: { rule: [1, 2] } });
 const rNonPack = checkG2Readiness({ ...fNonPack.input, schema: 2 });
 expect(problems(rNonPack)).toContain("flow-ref-missing");
});
