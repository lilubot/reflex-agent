import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../../src/types.ts";
import { evaluate, inspectFlow, matcherHits, parseReflex } from "../../src/core/index.ts";
import { compileSkill, gate, lower, segment, splitCommand, type IR } from "../../scripts/compile-skill.ts";
import { parseDirectives } from "../../scripts/compile/directives.ts";

const SKILL = `---
name: ship
description: Ship a change.
---

# Ship

1. Run \`npm test\`.
2. Commit with a message starting \`fix: \`.
3. Open a draft PR: \`gh pr create --draft --base main\`. Never merge.
`;

const IR0: IR = {
 trigger: ["ship"],
 steps: [
  { name: "test", command: "npm test", idempotent: true, body: "Run the suite.", cites: [8] },
  { name: "commit", command: "git commit", requires: "fix: ", idempotent: false, body: "Commit with a message starting `fix: `.", cites: [9] },
  { name: "pr", command: "gh pr create --draft --base main", idempotent: false, body: "Open the draft PR.", cites: [10] },
 ],
 done: { body: "Report the PR URL.", cites: [10] },
 blocks: [{ command: "gh pr merge", body: "Never merge.", cites: [10] }],
 moments: [],
 residual: [],
};

const flowOf = (files: Record<string, string>) => {
 const r = inspectFlow(Object.values(files).find((c) => /^flow:/m.test(c))!, "f.md", "pack");
 if ("message" in r) throw new Error(r.message);
 return r;
};

describe("compile-skill", () => {
 test("segment keeps source line numbers", () => {
  const s = segment(SKILL);
  expect(s.name).toBe("ship");
  expect(s.units.find((u) => u.text.startsWith("1."))!.line).toBe(8);
 });
 test("splitCommand separates base words from long flags (short flags combine, so they are not required)", () => {
  expect(splitCommand("gh pr create --draft --base main")).toEqual({ base: "gh pr create", flags: ["--draft", "--base"] });
  expect(splitCommand("node --test test/")).toEqual({ base: "node --test", flags: [] });
  expect(splitCommand("git push -u origin HEAD")).toEqual({ base: "git push", flags: [] });
  expect(splitCommand("git add locales && git commit -q -m \"x\" && git status --short")).toEqual({ base: "git commit", flags: [] });
  expect(splitCommand("node scripts/v.mjs --all | grep -v x")).toEqual({ base: "node scripts/v.mjs", flags: ["--all"] });
 });
 test("an escaped pipe stays in the command argument rather than starting a pipeline", () => {
  expect(splitCommand(String.raw`printf \| pnpm test`)).toEqual({ base: String.raw`printf \| pnpm`, flags: [] });
  expect(splitCommand(String.raw`printf \\| pnpm test`)).toEqual({ base: String.raw`printf \\`, flags: [] });
  expect(splitCommand(String.raw`printf report\|draft | tee report`)).toEqual({ base: String.raw`printf report\|draft`, flags: [] });
 });
 test("a cited IR lowers to an admitted, checked flow", () => {
  const { files } = lower(IR0, "ship", "a".repeat(64), "active");
  const g = gate(IR0, segment(SKILL).units, files);
  expect(g.problems).toEqual([]);
  const r = flowOf(files);
  expect(r.check.errors).toEqual([]);
  expect(r.flow.steps.map((s) => s.name)).toEqual(["done", "s3-pr", "s2-commit", "s1-test"]);
 });
 test("acts are anchored at command position and admit earlier checks", () => {
  const { flow } = flowOf(lower(IR0, "ship", "a".repeat(64), "active").files);
  const pr = flow.steps.find((s) => s.name === "s3-pr")!;
  expect(matcherHits(pr.act!, { command: "git add -A && gh pr create --base main --draft" }, "command")).toBe(true);
  expect(matcherHits(pr.act!, { command: "npm test" }, "command")).toBe(true);
  expect(matcherHits(pr.act!, { command: "cat notes-about-gh pr create.txt" }, "command")).toBe(false);
 });
 test("anti-invention: a literal outside its cited lines is refused", () => {
  const bad: IR = { ...IR0, steps: [{ ...IR0.steps[0]!, command: "npm run lint" }, ...IR0.steps.slice(1)] };
  const g = gate(bad, segment(SKILL).units, lower(bad, "ship", "a".repeat(64), "active").files);
  expect(g.admitted).toBe(false);
  expect(g.problems.join("\n")).toContain('"npm run lint" is not in its cited lines');
 });
 test("anti-invention: an uncited command sharing an inherited property name is refused", () => {
  const bad: IR = { ...IR0, steps: [{ ...IR0.steps[0]!, command: "constructor" }] };
  const result = compileSkill(SKILL, "SKILL.md", { ir: bad });
  expect(result.report.admitted).toBe(false);
  expect(result.report.problems).toContain('step test: "constructor" is not in its cited lines');
 });
 test("verb commands (commit, merge) may be named by verb alone", () => {
  const g = gate(IR0, segment(SKILL).units, lower(IR0, "ship", "a".repeat(64), "active").files);
  expect(g.admitted).toBe(true);
 });
 test("a step expected to fail is folded into the next step", () => {
  const ir: IR = { ...IR0, steps: [{ name: "repro", command: "npm test", idempotent: true, mayFail: true, body: "Reproduce.", cites: [8] }, ...IR0.steps.slice(1)] };
  const { flow } = flowOf(lower(ir, "ship", "a".repeat(64), "active").files);
  expect(flow.steps.map((s) => s.name)).toEqual(["done", "s2-pr", "s1-commit"]);
  const first = flow.steps.find((s) => s.name === "s1-commit")!;
  expect(first.body.startsWith("Reproduce.")).toBe(true);
  expect(matcherHits(first.act!, { command: "npm test" }, "command")).toBe(true);
 });
 test("shadow state is carried to every file", () => {
  const { files } = lower(IR0, "ship", "a".repeat(64), "shadow");
  for (const c of Object.values(files)) expect(c).toContain("state: shadow");
 });
 test("empty-body, empty-frontmatter, and comment-only skills are refused by compileSkill, gate, and CLI without emitting files", () => {
  const empties = [
   "\n",
   "\uFEFF  \r\n",
   "---\nname: empty\ndescription: Empty body.\n---\n\n",
   "---\n---\n",
   "---\n---",
   "<!-- just a comment -->",
   "---\nname: comm\ndescription: Comment only.\n---\n\n<!-- just a comment -->\n",
   "---\nname: comm2\ndescription: Multiline comment.\n---\n<!--\n  just a comment\n-->\n",
  ];
  for (const empty of empties) {
   const res = compileSkill(empty, "invalid-empty.md");
   expect(res.report.admitted).toBe(false);
   expect(res.report.problems).toContain("skill body is empty");
   expect(res.files).toEqual({});
   expect(res.thinPointer).toBe("");
   expect(res.report.files).toEqual([]);

   const g = gate(IR0, segment(empty).units, {});
   expect(g.admitted).toBe(false);
   expect(g.problems).toContain("skill body is empty");
  }

  const tmp = mkdtempSync(join(tmpdir(), "compile-empty-cli-"));
  try {
   const badSkill = join(tmp, "SKILL.md");
   const outDir = join(tmp, "out");
   writeFileSync(badSkill, "---\nname: comm2\ndescription: Multiline comment.\n---\n<!--\n  just a comment\n-->\n");
   const cli = Bun.spawnSync({
    cmd: [process.execPath, join(import.meta.dir, "..", "..", "scripts", "compile-skill.ts"), badSkill, "--deterministic", "--out", outDir, "--json"],
    cwd: tmp,
    stdout: "pipe",
    stderr: "pipe",
   });
   expect(cli.exitCode).toBe(1);
   expect(cli.stderr.toString()).toBe("");
   const report = JSON.parse(cli.stdout.toString());
   expect(report).toMatchObject({ admitted: false, files: [], problems: ["skill body is empty"] });
   expect(JSON.parse(readFileSync(join(outDir, "compile-report.json"), "utf8"))).toEqual(report);
   expect(readdirSync(outDir).filter((f) => f.endsWith(".md"))).toEqual([]);
  } finally {
   rmSync(tmp, { recursive: true, force: true });
  }
 });
 test("non-directive HTML comments alongside prose never leak into residual, rule files, or SKILL.md", () => {
  const skill = `---
name: prose-comm
description: Keep commits small.
---

<!-- leading comment -->
Keep commits small and focused. <!-- inline note -->
<!--
  multiline comment
  should not leak
-->
`;
  const res = compileSkill(skill, "prose-comm.md");
  expect(res.report.admitted).toBe(true);
  expect(res.ir.residual.join("\n")).not.toContain("<!--");
  expect(res.thinPointer).not.toContain("leading comment");
  expect(res.thinPointer).not.toContain("inline note");
  expect(res.thinPointer).not.toContain("multiline comment");
  const ruleText = res.files["prompt-01-prose-comm.md"]!;
  expect(ruleText).toContain("Keep commits small");
  expect(ruleText).not.toContain("inline note");
  expect(ruleText).not.toContain("multiline comment");
  expect(ruleText).not.toContain("<!-- leading");
 });
 test("nested HTML examples hide directives and prose without shifting real citations", () => {
  const skill = `---
name: commented-examples
description: Verify changes.
---

<!-- Example:
 <!-- nested example -->
 <!-- reflex:step name=example command="bun build" -->
 1. Run \`bun lint\`.
-->

<!-- reflex:step name=verify
 command="bun test"
-->
1. Run \`bun test\`.
`;
  const res = compileSkill(skill, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.ir.steps.map(({ name, command, cites }) => ({ name, command, cites }))).toEqual([
   { name: "verify", command: "bun test", cites: [12, 13, 14, 15] },
  ]);
  expect(res.ir.residual).toEqual([]);
 });
 test("legacy prose TDD baseline step ('confirm a failing baseline') folds mayFail without tdd-rail", () => {
  const legacyTdd = `---
name: tdd-guard
description: Enforce TDD before committing.
---
# TDD Guard

1. Run the test suite with \`pnpm test\` to confirm a failing baseline before editing.
2. Run \`pnpm test\` again after your fix and verify all tests pass.
3. Commit with \`git commit -m "fix: ..."\`.
`;
  const res = compileSkill(legacyTdd, "tdd-guard.md");
  expect(res.report.admitted).toBe(true);
  expect(res.ir.steps[0]?.mayFail).toBe(true);
  expect(res.ir.steps[0]?.redGreen).toBeUndefined();
  const flow = flowOf(res.files).flow;
  expect(flow.steps.map((s) => s.name)).toEqual(["done", "s2-git-commit", "s1-pnpm-test-2"]);
  expect(res.report.shadowSafety?.passed).toBe(true);
  expect(res.report.shadowSafety?.pass2FalseBlockCount).toBe(0);

  const railTdd = legacyTdd.replace("# TDD Guard", "# TDD Guard\n\n<!-- reflex:profile bricks: tdd-rail -->");
  const railRes = compileSkill(railTdd, "tdd-guard.md");
  expect(railRes.report.admitted).toBe(true);
  expect(railRes.ir.steps[0]?.redGreen).toBe(true);
  const railFlowText = Object.values(railRes.files).find((c) => /^flow:/m.test(c))!;
  expect(railFlowText).toContain("red | green");
  expect(railFlowText).toContain("fail:");
 });
 test("empty frontmatter before a markdown horizontal rule honors reflex:profile posture: strict", () => {
  const skill = "---\n---\n<!-- reflex:profile posture: strict -->\n\n---\n\n1. Run `npm test`.\n";
  const dir = parseDirectives(skill);
  expect(dir.errors).toEqual([]);
  expect(dir.hasProfile).toBe(true);
  expect(dir.profile.posture).toBe("strict");
  expect(dir.honored).toContain("profile@3");

  const res = compileSkill(skill, "strict-hr.md");
  expect(res.report.admitted).toBe(true);
  expect(res.report.profile.posture).toBe("strict");
  expect(res.report.diagnostics.directivesHonored).toContain("profile@3");
 });

 test("empty frontmatter aligns segment, compileSkill, and deterministic body sizing before HRs, fences, and body metadata", () => {
  const hrStepSkill = [
   "---",
   "---",
   "<!-- reflex:profile posture: strict -->",
   '<!-- reflex:step name=lint command="npm run lint" -->',
   "",
   "1. Run `npm run lint`.",
   "",
   "---",
   "",
   "2. Run `npm test`.",
   "",
  ].join("\n");
  const seg1 = segment(hrStepSkill);
  expect(seg1.name).toBe("skill");
  expect(seg1.units[0]?.line).toBe(3);
  const res1 = compileSkill(hrStepSkill, "hr-step.md");
  expect(res1.report.admitted).toBe(true);
  expect(res1.report.problems).toEqual([]);
  expect(res1.ir.steps.map((s) => s.name)).toEqual(["lint", "npm-test"]);

  const proseOnlyBeforeHr = [
   "---",
   "---",
   "1. Run `npm run lint`.",
   "",
   "---",
   "",
   "See notes above.",
   "",
  ].join("\n");
  const res2 = compileSkill(proseOnlyBeforeHr, "hr-prose.md");
  expect(res2.report.admitted).toBe(true);
  expect(res2.ir.steps.map((s) => s.command)).toContain("npm run lint");

  const crlfBomGuardSkill = [
   "\uFEFF---",
   "---",
   "<!-- reflex:profile posture: strict -->",
   '<!-- reflex:guard command="rm -rf" body="Never run rm -rf." -->',
   "",
   "1. Run `npm test`.",
   "",
   "---",
   "",
   "2. Check `git status`.",
   "",
  ].join("\r\n");
  const res3 = compileSkill(crlfBomGuardSkill, "crlf-bom-guard.md");
  expect(res3.report.admitted).toBe(true);
  expect(res3.report.problems).toEqual([]);
  expect(res3.report.profile.posture).toBe("strict");
  expect(res3.ir.blocks.some((b) => b.command === "rm -rf")).toBe(true);
  expect(res3.ir.steps.map((s) => s.command)).toEqual(["npm test", "git status"]);

  const fencedHrSkill = [
   "---",
   "---",
   "1. Check `git status`.",
   "",
   "```markdown",
   "---",
   '<!-- reflex:step name=fake command="rm -rf /" -->',
   "```",
   "",
   "2. Run `npm test`.",
   "",
  ].join("\n");
  const res4 = compileSkill(fencedHrSkill, "fenced-hr.md");
  expect(res4.report.admitted).toBe(true);
  expect(res4.ir.steps.map((s) => s.command)).toEqual(["git status", "npm test"]);
  expect(res4.ir.steps.some((s) => s.name === "fake" || s.command.includes("rm -rf"))).toBe(false);

  const bodyMetaSkill = [
   "---",
   "---",
   "name: hijacked-name",
   "description: hijacked-desc",
   "",
   "1. Run `npm test`.",
   "",
   "---",
   "",
   "2. Check `git status`.",
   "",
  ].join("\n");
  const seg5 = segment(bodyMetaSkill);
  expect(seg5.name).toBe("skill");
  expect(seg5.description).toBe("");
  const res5 = compileSkill(bodyMetaSkill, "body-meta.md");
  expect(res5.report.admitted).toBe(true);
  expect(res5.ir.steps.map((s) => s.command)).toEqual(["npm test", "git status"]);
  expect(res5.report.diagnostics.originalTokensEst).toBeGreaterThanOrEqual(
   Math.ceil(bodyMetaSkill.slice("---\n---\n".length).length / 4),
  );
 });

 test("Tier 5 (B2): non-word-ending commands (ls ., git add ., rm -rf /) use context-aware end boundary", () => {
  const skill = `---
name: dot-step
description: List cwd and stage files safely.
---

<!-- reflex:step name=list-cwd command="ls ." -->
<!-- reflex:guard command="rm -rf /" body="Never wipe root." -->
1. Run \`ls .\`.
2. Stage with \`git add .\`.
`;
  const res = compileSkill(skill, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.report.problems).toEqual([]);
  expect(res.report.shadowSafety?.passed).toBe(true);
  expect(res.report.shadowSafety?.pass2Done).toBe(true);

  const flow = flowOf(res.files).flow;
  const s1 = flow.steps.find((s) => s.name === "s1-list-cwd")!;
  const s2 = flow.steps.find((s) => s.name.startsWith("s2-"))!;
  expect(matcherHits(s1.act!, { tool: "bash", command: "ls ." }, "command")).toBe(true);
  expect(matcherHits(s1.act!, { tool: "bash", command: "(ls .)" }, "command")).toBe(true);
  expect(matcherHits(s1.act!, { tool: "bash", command: "ls .." }, "command")).toBe(false);
  expect(matcherHits(s1.act!, { tool: "bash", command: "(ls ..)" }, "command")).toBe(false);
  expect(matcherHits(s2.act!, { tool: "bash", command: "git add ." }, "command")).toBe(true);
  expect(matcherHits(s2.act!, { tool: "bash", command: "(git add .)" }, "command")).toBe(true);
  expect(matcherHits(s2.act!, { tool: "bash", command: "git add .." }, "command")).toBe(false);
  expect(matcherHits(s2.act!, { tool: "bash", command: "(git add ..)" }, "command")).toBe(false);
  expect(matcherHits(s1.ok[0]!.when[0]!, { tool: "bash", command: "(ls .)" }, "command")).toBe(true);
  expect(matcherHits(s2.ok[0]!.when[0]!, { tool: "bash", command: "(git add .)" }, "command")).toBe(true);

  const guardFile = Object.keys(res.files).find((k) => k.startsWith("block-01-"))!;
  const guardRule = parseReflex(res.files[guardFile]!.replace(/^state:\s*shadow\s*$/gm, "state: active"), guardFile, "pack");
  if ("message" in guardRule) throw new Error(guardRule.message);
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };
  expect(evaluate([guardRule], { event: "tool", fields: { tool: "bash", command: "rm -rf /" } }, cfg).block?.reflex.id).toBe(guardRule.id);
  expect(evaluate([guardRule], { event: "tool", fields: { tool: "bash", command: "(rm -rf /)" } }, cfg).block?.reflex.id).toBe(guardRule.id);
  expect(evaluate([guardRule], { event: "tool", fields: { tool: "bash", command: "rm -rf /tmp" } }, cfg).block).toBeUndefined();
  expect(evaluate([guardRule], { event: "tool", fields: { tool: "bash", command: "(rm -rf /tmp)" } }, cfg).block).toBeUndefined();
 });

 test("a command, tool and path guard blocks only when all three match", () => {
  const skill = `---
name: scoped-guard
description: Check a scoped guard.
---

<!-- reflex:guard command="git push" tool="bash" path="^protected/" body="Do not push protected paths." -->
1. Run \`bun test\`.
`;
  const res = compileSkill(skill, "SKILL.md");
  const file = Object.keys(res.files).find((k) => k.startsWith("block-01-"))!;
  const markdown = res.files[file]!;
  expect(markdown.split("\n").find((line) => line.startsWith("match:"))).toBe(
   String.raw`match: tool~^(?:bash)$,path~^protected/,command~(?:^|[\n;&|(]\s*)\bgit\s+push(?![\w-])`,
  );
  const rule = parseReflex(markdown.replace(/^state:\s*shadow\s*$/gm, "state: active"), file, "pack");
  if ("message" in rule) throw new Error(rule.message);
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };
  const fields = { tool: "bash", path: "protected/file", command: "git push origin" };
  const block = (actual: typeof fields) => evaluate([rule], { event: "tool", fields: actual }, cfg).block?.reflex.id;
  expect(block(fields)).toBe(rule.id);
  expect(block({ ...fields, tool: "edit" })).toBeUndefined();
  expect(block({ ...fields, path: "other/file" })).toBeUndefined();
  expect(block({ ...fields, command: "git status" })).toBeUndefined();
 });

 test("Round 4 (Bug 1): ownCmdSource preserves requires when command includes short flag, quoted arg, or =flag stripped by splitCommand", () => {
  const cases = [
   {
    name: "tag-req",
    stepLine: '<!-- reflex:step name=tag command="git tag -a v1" requires="-a" idempotent=false body="Tag with git tag -a v1." -->',
    good: "git tag -a v1",
    bad: "git tag v1",
   },
   {
    name: "commit-req",
    stepLine: `<!-- reflex:step name=commit command="git commit -m 'fix: issue'" requires="fix:" idempotent=false body="Commit with git commit -m 'fix: issue'." -->`,
    good: "git commit -m 'fix: issue'",
    bad: "git commit -m 'feat: other'",
   },
   {
    name: "tap-req",
    stepLine: '<!-- reflex:step name=tap command="node --test --test-reporter=tap test/a.test.js" requires="--test-reporter=tap" idempotent=true body="Run node --test --test-reporter=tap test/a.test.js." -->',
    good: "node --test --test-reporter=tap test/a.test.js",
    bad: "node --test test/a.test.js",
   },
   {
    name: "draft-req",
    stepLine: '<!-- reflex:step name=pr command="gh pr create --draft --base main" requires="--draft" idempotent=false body="Open draft PR with gh pr create --draft --base main." -->',
    good: "gh pr create --draft --base main",
    bad: "gh pr create --draft-only --base main",
   },
  ];
  for (const tc of cases) {
   const skill = `---\nname: ${tc.name}\ndescription: ${tc.name}.\n---\n\n${tc.stepLine}\n`;
   const res = compileSkill(skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);
   const flow = flowOf(res.files).flow;
   const step = flow.steps.find((s) => s.name.startsWith("s1-"))!;
   expect(matcherHits(step.ok[0]!.when[0]!, { tool: "bash", command: tc.good }, "command")).toBe(true);
   expect(matcherHits(step.ok[0]!.when[0]!, { tool: "bash", command: tc.bad }, "command")).toBe(false);
  }
 });

 test("Round 5: ownCmdSource uses leading positive lookahead when requires overlaps command base or has special chars/multi-command context", () => {
  const cases = [
   {
    name: "tag-overlap-sub",
    stepLine: '<!-- reflex:step name=tag command="git tag -a v2" requires="tag -a" idempotent=false body="Create annotated tag git tag -a v2." -->',
    good: ["git tag -a v2", "git status && git tag -a v2", "(git tag -a v2)"],
    bad: ["git tag v2", "echo tag -a && git tag v2", "git tag v2 && echo tag -a"],
   },
   {
    name: "tag-overlap-full",
    stepLine: '<!-- reflex:step name=tag command="git tag -a v2" requires="git tag -a" idempotent=false body="Create annotated tag git tag -a v2." -->',
    good: ["git tag -a v2", "git status && git tag -a v2"],
    bad: ["git tag v2", "echo git tag -a && git tag v2", "git tag v2 && echo git tag -a"],
   },
   {
    name: "comma-requires",
    stepLine: '<!-- reflex:step name=echo-comma command="echo a,b" requires="a,b" idempotent=true body="Run echo a,b." -->',
    good: ["echo a,b", "pwd && echo a,b"],
    bad: ["echo a", "printf a,b"],
   },
   {
    name: "pipe-requires",
    stepLine: '<!-- reflex:step name=pipe-req command="echo a | cat" requires="a | cat" idempotent=true body="Run echo a | cat." -->',
    good: ["echo a | cat", "pwd && echo a | cat"],
    bad: ["echo a", "echo b | cat"],
   },
   {
    name: "force-flag",
    stepLine: '<!-- reflex:step name=push command="git push --force" requires="--force" idempotent=false body="Push with git push --force." -->',
    good: ["git push --force", "git fetch && git push --force"],
    bad: ["git push --force-with-lease", "git push"],
   },
   {
    name: "meta-nonword-start",
    stepLine: '<!-- reflex:step name=tool command="./bin/run ^$()[v2]" requires="^$()[v2]" idempotent=true body="Run ./bin/run ^$()[v2]." -->',
    good: ["./bin/run ^$()[v2]", "echo ok && ./bin/run ^$()[v2]"],
    bad: ["./bin/run v2", "foo./bin/run ^$()[v2]", "echo ./bin/run ^$()[v2] && ./bin/run v2"],
   },
  ];

  for (const tc of cases) {
   const skill = `---\nname: ${tc.name}\ndescription: ${tc.name}.\n---\n\n${tc.stepLine}\n`;
   const res = compileSkill(skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);
   const { flow, check } = flowOf(res.files);
   expect(check.errors).toEqual([]);
   const step = flow.steps.find((s) => s.name.startsWith("s1-"))!;
   const cmdMatcher = step.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cmdMatcher.source.length).toBeLessThanOrEqual(300);
   for (const g of tc.good) {
    expect(matcherHits(cmdMatcher, { tool: "bash", command: g }, "command")).toBe(true);
   }
   for (const b of tc.bad) {
    expect(matcherHits(cmdMatcher, { tool: "bash", command: b }, "command")).toBe(false);
   }
  }

  // Multi-step chaining: git status -> git tag -a v2 (requires="tag -a") parses cleanly and chains in one compound command
  const chainedSkill = [
   "---",
   "name: chain-overlap-req",
   "description: Chain status then annotated tag.",
   "---",
   "",
   '<!-- reflex:step name=status command="git status" idempotent=true body="Check git status." -->',
   '<!-- reflex:step name=tag command="git tag -a v2" requires="tag -a" idempotent=false body="Create annotated tag git tag -a v2." -->',
   "",
  ].join("\n");
  const chained = compileSkill(chainedSkill, "SKILL.md", { state: "active" });
  expect(chained.report.admitted).toBe(true);
  expect(chained.report.problems).toEqual([]);
  expect(chained.report.shadowSafety?.passed).toBe(true);
  const s1 = flowOf(chained.files).flow.steps.find((s) => s.name === "s1-status")!;
  const chainOk = s1.ok.find((o) => o.assign.length === 2)!;
  expect(chainOk.when.every((m) => matcherHits(m, { tool: "bash", command: "git status && git tag -a v2" }, "command"))).toBe(true);
  expect(chainOk.when.every((m) => matcherHits(m, { tool: "bash", command: "git status && git tag v2" }, "command"))).toBe(false);
 });

 test("Round 6 (Bugs 1-3 + invokes flag isolation): b.unless leading lookahead, pipe segWild, multi-segment requires, and --flag isolation", () => {
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };

  // Bug 1: overlapping b.unless in guard directives, prose prohibitions, non-word-start commands, and shadow-safety with matching step
  const guardCases = [
   {
    name: "guard-tag-sub",
    skill: [
     "---",
     "name: guard-tag-sub",
     "description: Require annotated tags.",
     "---",
     "",
     '<!-- reflex:guard command="git tag" unless="tag -a" body="Never create lightweight tag; use git tag -a." -->',
     '<!-- reflex:step name=test command="bun test" idempotent=true body="Run bun test." -->',
     "",
    ].join("\n"),
    file: "block-01-git-tag.md",
    allow: ["git tag -a v2", "git status && git tag -a v2"],
    block: ["git tag v2", "echo tag -a && git tag v2", "git tag v2 && echo tag -a"],
   },
   {
    name: "guard-tag-full-with-step",
    skill: [
     "---",
     "name: guard-tag-full-with-step",
     "description: Require annotated tags with matching step.",
     "---",
     "",
     '<!-- reflex:guard command="git tag" unless="git tag -a" body="Never create lightweight tag; use git tag -a." -->',
     '<!-- reflex:step name=tag command="git tag -a v2" requires="git tag -a" idempotent=false body="Run git tag -a v2." -->',
     "",
    ].join("\n"),
    file: "block-01-git-tag.md",
    allow: ["git tag -a v2", "git status && git tag -a v2"],
    block: ["git tag v2", "echo git tag -a && git tag v2", "git tag v2 && echo git tag -a"],
   },
   {
    name: "guard-push-prose",
    skill: [
     "---",
     "name: guard-push-prose",
     "description: Safe force push.",
     "---",
     "",
     "1. Run `bun test`.",
     "Never run `git push` unless `git push --force-with-lease`.",
     "",
    ].join("\n"),
    file: "block-01-git-push.md",
    allow: ["git push --force-with-lease", "git fetch && git push --force-with-lease"],
    block: ["git push --force", "git push", "echo git push --force-with-lease && git push", "git push && echo git push --force-with-lease"],
   },
   {
    name: "guard-nonword-unless",
    skill: [
     "---",
     "name: guard-nonword-unless",
     "description: Guard ./bin/run.",
     "---",
     "",
     '<!-- reflex:guard command="./bin/run" unless="--dry-run" body="Require --dry-run on ./bin/run." -->',
     '<!-- reflex:step name=test command="bun test" idempotent=true body="Run bun test." -->',
     "",
    ].join("\n"),
    file: "block-01-bin-run.md",
    allow: ["./bin/run --dry-run", "foo./bin/run", "(./bin/run --dry-run)"],
    block: ["./bin/run", "echo --dry-run && ./bin/run", "./bin/run && echo --dry-run", "(./bin/run)"],
   },
  ];
  for (const gc of guardCases) {
   const res = compileSkill(gc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);
   const rule = parseReflex(res.files[gc.file]!, gc.file, "pack");
   if ("message" in rule) throw new Error(rule.message);
   if (rule.match.kind === "regex") expect(rule.match.source.length).toBeLessThanOrEqual(300);
   for (const cmd of gc.allow) {
    expect(evaluate([rule], { event: "tool", fields: { tool: "bash", command: cmd } }, cfg).block).toBeUndefined();
   }
   for (const cmd of gc.block) {
    expect(evaluate([rule], { event: "tool", fields: { tool: "bash", command: cmd } }, cfg).block?.reflex.id).toBe(rule.id);
   }
  }

  // Bug 2, Bug 3, and invokes long-flag segment isolation
  const cmdCases = [
   {
    name: "pipe-bounded-segwild",
    stepLine: '<!-- reflex:step name=pipe command="echo a | cat" requires="a | cat" idempotent=true body="Run echo a | cat." -->',
    good: ["echo a | cat", "pwd && echo a | cat"],
    bad: ['echo a && printf "a | cat"', 'echo a; printf "a | cat"', 'echo a || printf "a | cat"', 'echo a\nprintf "a | cat"', "echo a", "echo b | cat"],
   },
   {
    name: "pipe-diff-rg",
    stepLine: '<!-- reflex:step name=diff-rg command="git diff main | rg TODO" requires="rg TODO" idempotent=true body="Run git diff main | rg TODO." -->',
    good: ["git diff main | rg TODO", "pwd && git diff main | rg TODO"],
    bad: ["git diff main", "git diff main && rg TODO", "echo rg TODO && git diff main", "git diff main || rg TODO"],
   },
   {
    name: "pipe-echo-cat",
    stepLine: '<!-- reflex:step name=echo-cat command="echo a | cat" requires="cat" idempotent=true body="Run echo a | cat." -->',
    good: ["echo a | cat", "pwd && echo a | cat"],
    bad: ["echo a", "echo a && cat", "echo cat && echo a"],
   },
   {
    name: "compound-bun-tag",
    stepLine: '<!-- reflex:step name=test-tag command="bun test && git tag -a v2" requires="bun test" idempotent=false body="Run bun test && git tag -a v2." -->',
    good: ["bun test && git tag -a v2", "git status && bun test && git tag -a v2"],
    bad: ["git tag -a v2", "bun test", "echo bun test; git tag -a v2", "echo bun test && git tag -a v2"],
   },
   {
    name: "compound-prep-tag",
    stepLine: '<!-- reflex:step name=prep-tag command="echo prep && git tag -a v2" requires="echo prep" idempotent=false body="Run echo prep && git tag -a v2." -->',
    good: ["echo prep && git tag -a v2"],
    bad: ["git tag -a v2", "echo prep", "echo prep; git tag -a v2"],
   },
   {
    name: "compound-tag-req-in-second",
    stepLine: '<!-- reflex:step name=test-tag-a command="bun test && git tag -a v2" requires="tag -a" idempotent=false body="Run bun test && git tag -a v2." -->',
    good: ["bun test && git tag -a v2"],
    bad: ["bun test && git tag v2", "bun test && git tag v2 && echo tag -a", "echo tag -a && bun test && git tag v2"],
   },
   {
    name: "invokes-long-flag-isolation",
    stepLine: '<!-- reflex:step name=pr command="gh pr create --draft --base main" requires="--draft" idempotent=false body="Open draft PR with gh pr create --draft --base main." -->',
    good: ["gh pr create --draft --base main", "gh pr create --base main --draft"],
    bad: ["gh pr create --base main", "gh pr create --base main && echo --draft", "gh pr create --base main; echo --draft"],
   },
  ];
  for (const cc of cmdCases) {
   const skill = `---\nname: ${cc.name}\ndescription: ${cc.name}.\n---\n\n${cc.stepLine}\n`;
   const res = compileSkill(skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);
   const { flow, check } = flowOf(res.files);
   expect(check.errors).toEqual([]);
   const step = flow.steps.find((s) => s.name.startsWith("s1-"))!;
   const cmdMatcher = step.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cmdMatcher.source.length).toBeLessThanOrEqual(300);
   for (const g of cc.good) expect(matcherHits(cmdMatcher, { tool: "bash", command: g }, "command")).toBe(true);
   for (const b of cc.bad) expect(matcherHits(cmdMatcher, { tool: "bash", command: b }, "command")).toBe(false);
  }
 });

 test("Round 7 (Bugs 1-3): ReDoS/JSC match-limit immunity at n=6000, || vs single-pipe isolation, and quote-aware splitCommand/ownCmdSource", () => {
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };

  // Bug 3 unit: quote-aware splitCommand
  expect(splitCommand('rg "foo|bar" src')).toEqual({ base: 'rg "foo|bar" src', flags: [] });
  expect(splitCommand("jq '.foo | .bar' data.json")).toEqual({ base: "jq '.foo | .bar' data.json", flags: [] });
  expect(splitCommand('echo "a && b" | cat')).toEqual({ base: 'echo "a && b"', flags: [] });
  expect(splitCommand("echo 'a;b' && echo c")).toEqual({ base: "echo 'a;b'", flags: [] });
  expect(splitCommand('grep -E "err|warn" --count log.txt')).toEqual({ base: "grep -E", flags: ["--count"] });

  // Bug 1: ReDoS & Bun JSC match-limit immunity on b.unless and step.ok (n=4500 within 20k INPUT_CAP + n=6000 direct regex)
  const guardPipeSkill = [
   "---",
   "name: r7-guard-pipe",
   "description: Guard with pipe unless.",
   "---",
   "",
   '<!-- reflex:guard command="git push" unless="a | b" body="Require a | b." -->',
   '<!-- reflex:step name=test command="bun test" idempotent=true body="Run bun test." -->',
   "",
  ].join("\n");
  const gpRes = compileSkill(guardPipeSkill, "SKILL.md", { state: "active" });
  expect(gpRes.report.admitted).toBe(true);
  const gpRule = parseReflex(gpRes.files["block-01-git-push.md"]!, "block-01-git-push.md", "pack");
  if ("message" in gpRule) throw new Error(gpRule.message);
  if (gpRule.match.kind !== "regex") throw new Error("expected regex");

  for (const [cmd, expBlock] of [
   ["x | ".repeat(4500) + "git push --force", true],
   ["git push --force" + " | x".repeat(6000), true],
   ["git push --force" + " | a".repeat(6000), true],
   ["(".repeat(4500) + "git push --force", true],
   ["x | ".repeat(100) + "git push --force | a | b", false],
  ] as const) {
   const t0 = performance.now();
   const out = evaluate([gpRule], { event: "tool", fields: { tool: "bash", command: cmd } }, cfg);
   const dt = performance.now() - t0;
   expect(Boolean(out.block)).toBe(expBlock);
   expect(dt).toBeLessThan(25);
  }
  for (const [cmd, expHit] of [
   ["x | ".repeat(6000) + "git push --force", true],
   ["(".repeat(6000) + "git push --force", true],
   ["git push --force" + " | x".repeat(6000), true],
   ["git push --force" + " | a".repeat(6000), true],
  ] as const) {
   const t0 = performance.now();
   const hit = gpRule.match.regex.test(cmd);
   const dt = performance.now() - t0;
   expect(hit).toBe(expHit);
   expect(dt).toBeLessThan(25);
  }

  const stepPipeSkill = [
   "---",
   "name: r7-step-pipe",
   "description: Step with pipe requires.",
   "---",
   "",
   '<!-- reflex:step name=pipe command="echo a | cat" requires="a | cat" idempotent=true body="Run echo a | cat." -->',
   "",
  ].join("\n");
  const spRes = compileSkill(stepPipeSkill, "SKILL.md", { state: "active" });
  expect(spRes.report.admitted).toBe(true);
  const spMatcher = flowOf(spRes.files).flow.steps.find((s) => s.name === "s1-pipe")!.ok[0]!.when.find((w) => w.field === "command")!;
  for (const [cmd, expHit] of [
   ["x | ".repeat(4500) + "echo a | cat", true],
   ["echo a | cat" + " | x".repeat(6000), true],
   ["x | ".repeat(4500) + "echo a | x", false],
  ] as const) {
   const t0 = performance.now();
   const hit = matcherHits(spMatcher, { tool: "bash", command: cmd }, "command");
   const dt = performance.now() - t0;
   expect(hit).toBe(expHit);
   expect(dt).toBeLessThan(25);
  }
  for (const [cmd, expHit] of [
   ["x | ".repeat(6000) + "echo a | cat", true],
   ["echo a | cat" + " | x".repeat(6000), true],
   ["x | ".repeat(6000) + "echo a | x", false],
  ] as const) {
   const t0 = performance.now();
   const hit = spMatcher.regex.test(cmd);
   const dt = performance.now() - t0;
   expect(hit).toBe(expHit);
   expect(dt).toBeLessThan(25);
  }

  // MAX_REGEX <= 300 preserved on five-seg, six-seg, and pipe-and-or-in-same-cmd
  for (const longCase of [
   {
    name: "five-seg",
    stepLine: '<!-- reflex:step name=five command="git fetch && git status && bun test && pnpm typecheck && git tag -a v2" requires="tag -a" idempotent=false body="Run git fetch && git status && bun test && pnpm typecheck && git tag -a v2." -->',
    good: "git fetch && git status && bun test && pnpm typecheck && git tag -a v2",
    bad: "git fetch && git status && bun test && pnpm typecheck && git tag v2",
   },
   {
    name: "six-seg",
    stepLine: '<!-- reflex:step name=six command="git fetch --all && git status --short && bun test --bail && pnpm typecheck && pnpm lint && git tag -a v2" requires="tag -a" idempotent=false body="Run git fetch --all && git status --short && bun test --bail && pnpm typecheck && pnpm lint && git tag -a v2." -->',
    good: "git fetch --all && git status --short && bun test --bail && pnpm typecheck && pnpm lint && git tag -a v2",
    bad: "git fetch --all && git status --short && bun test --bail && pnpm typecheck && pnpm lint && git tag v2",
   },
   {
    name: "pipe-and-or",
    stepLine: '<!-- reflex:step name=pao command="echo a | cat && echo b" requires="a | cat" idempotent=true body="Run echo a | cat && echo b." -->',
    good: "echo a | cat && echo b",
    bad: "echo a | cat || echo b",
   },
  ]) {
   const res = compileSkill(`---\nname: ${longCase.name}\ndescription: ${longCase.name}.\n---\n\n${longCase.stepLine}\n`, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   const cm = flowOf(res.files).flow.steps.find((s) => s.name.startsWith("s1-"))!.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cm.source.length).toBeLessThanOrEqual(300);
   expect(matcherHits(cm, { tool: "bash", command: longCase.good }, "command")).toBe(true);
   expect(matcherHits(cm, { tool: "bash", command: longCase.bad }, "command")).toBe(false);
  }

  // Bug 2: segWildFor with ||, ;, && never crosses single pipe |
  for (const gc of [
   {
    unless: "foo || bar",
    allow: ["git push || foo || bar", "git push --force || foo || bar"],
    block: ["git push | echo 'foo || bar'", "echo 'foo || bar' && git push", "git push --force"],
   },
   {
    unless: "foo; bar",
    allow: ["git push; foo; bar"],
    block: ["git push | echo 'foo; bar'", "git push --force"],
   },
   {
    unless: "foo && bar",
    allow: ["git push && foo && bar"],
    block: ["git push | echo 'foo && bar'", "git push --force"],
   },
  ]) {
   const sk = `---\nname: g-sep\ndescription: g-sep.\n---\n\n<!-- reflex:guard command="git push" unless="${gc.unless}" body="Require ${gc.unless}." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`;
   const res = compileSkill(sk, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   const rule = parseReflex(res.files["block-01-git-push.md"]!, "block-01-git-push.md", "pack");
   if ("message" in rule) throw new Error(rule.message);
   for (const cmd of gc.allow) expect(evaluate([rule], { event: "tool", fields: { tool: "bash", command: cmd } }, cfg).block).toBeUndefined();
   for (const cmd of gc.block) expect(evaluate([rule], { event: "tool", fields: { tool: "bash", command: cmd } }, cfg).block?.reflex.id).toBe(rule.id);
  }

  // Bug 3: quoted separators in single- & multi-segment commands (directive & --ir)
  const quotedCases = [
   {
    name: "q-rg-single",
    stepLine: `<!-- reflex:step name=rg command='rg "foo|bar" src' idempotent=true body='Run rg "foo|bar" src.' -->`,
    good: ['rg "foo|bar" src', 'pwd && rg "foo|bar" src'],
    bad: ['rg "foo" src', 'rg "bar" src'],
   },
   {
    name: "q-rg-wc",
    stepLine: `<!-- reflex:step name=rg command='rg "a|b" src | wc -l' requires="wc -l" idempotent=true body='Run rg "a|b" src | wc -l.' -->`,
    good: ['rg "a|b" src | wc -l'],
    bad: ['rg "a" src | wc -l', 'rg "a|b" src && wc -l'],
   },
   {
    name: "q-rg-head",
    stepLine: `<!-- reflex:step name=rg command='rg "foo|bar" src | head' idempotent=true body='Run rg "foo|bar" src | head.' -->`,
    good: ['rg "foo|bar" src | head'],
    bad: ['rg "foo" src | head', 'rg "foo|bar" src'],
   },
   {
    name: "q-jq-head",
    stepLine: `<!-- reflex:step name=jq command="jq '.foo | .bar' data.json | head" idempotent=true body="Run jq '.foo | .bar' data.json | head." -->`,
    good: ["jq '.foo | .bar' data.json | head"],
    bad: ["jq '.foo' data.json | head", "jq '.foo | .bar' data.json"],
   },
   {
    name: "q-echo-and-cat",
    stepLine: `<!-- reflex:step name=echo command='echo "a && b" | cat' requires="cat" idempotent=true body='Run echo "a && b" | cat.' -->`,
    good: ['echo "a && b" | cat'],
    bad: ['echo "a" | cat', 'echo "a && b" && cat'],
   },
   {
    name: "q-echo-semi-cat",
    stepLine: `<!-- reflex:step name=echo command='echo "a; b" | cat' idempotent=true body='Run echo "a; b" | cat.' -->`,
    good: ['echo "a; b" | cat'],
    bad: ['echo "a" | cat', 'echo "a; b" && cat'],
   },
   {
    name: "q-echo-single-semi",
    stepLine: `<!-- reflex:step name=semi command="echo 'a;b' && echo c" requires="echo c" idempotent=true body="Run echo 'a;b' && echo c." -->`,
    good: ["echo 'a;b' && echo c"],
    bad: ["echo 'a' && echo c", "echo 'a;b' | echo c"],
   },
   {
    name: "q-grep-done",
    stepLine: `<!-- reflex:step name=grep command='grep -E "err|warn" log.txt && echo done' idempotent=true body='Run grep -E "err|warn" log.txt && echo done.' -->`,
    good: ['grep -E "err|warn" log.txt && echo done'],
    bad: ['grep -E "err|warn" log.txt', 'grep -E "err|warn" log.txt | echo done'],
   },
   {
    name: "q-grep-count-done",
    stepLine: `<!-- reflex:step name=grep command='grep -E "err|warn" --count log.txt && echo done' idempotent=true body='Run grep -E "err|warn" --count log.txt && echo done.' -->`,
    good: ['grep -E "err|warn" --count log.txt && echo done'],
    bad: ['grep -E "err|warn" log.txt && echo done'],
   },
  ];
  for (const qc of quotedCases) {
   const res = compileSkill(`---\nname: ${qc.name}\ndescription: ${qc.name}.\n---\n\n${qc.stepLine}\n`, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);
   const { flow, check } = flowOf(res.files);
   expect(check.errors).toEqual([]);
   const cm = flow.steps.find((s) => s.name.startsWith("s1-"))!.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cm.source.length).toBeLessThanOrEqual(300);
   for (const g of qc.good) expect(matcherHits(cm, { tool: "bash", command: g }, "command")).toBe(true);
   for (const b of qc.bad) expect(matcherHits(cm, { tool: "bash", command: b }, "command")).toBe(false);
  }

  const irSkill = `---\nname: ir-rg\ndescription: ir-rg.\n---\n\nRun \`rg "a|b" src | wc -l\`.\n`;
  const irRes = compileSkill(irSkill, "SKILL.md", {
   mode: "ir",
   state: "active",
   ir: {
    trigger: ["ir-rg"],
    steps: [{ name: "rg", command: 'rg "a|b" src | wc -l', requires: "wc -l", idempotent: true, body: 'Run rg "a|b" src | wc -l.', cites: [6] }],
    done: { body: "Done.", cites: [6] },
    blocks: [],
    moments: [],
    residual: [],
   },
  });
  expect(irRes.report.admitted).toBe(true);
  expect(irRes.report.problems).toEqual([]);
 });

 test("Round 8: Last-Core Equivalence, segment-aligned requires, 6-separator isolation, quoted requires/unless, MAX_REGEX<=300, and PartB.5", () => {
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };

  // 1. Repeated matching cores across |, ||, ;, &&, (, and quotes execute < 25ms with zero JSC matchLimit fail-open
  const guardScaleCases: Array<{
   cmd: string;
   unless: string;
   probes: Array<[string, boolean]>;
  }> = [
   {
    cmd: "git push",
    unless: "a | b",
    probes: [
     ["git push | ".repeat(500) + "a | b ; git push --force", true],
     ["git push|".repeat(500) + "a | b;git push", true],
     ["git push | ".repeat(1800) + "a | b ; git push --force", true],
     ["git push | ".repeat(1800) + "a | b", false],
     ["git push --force ; git push | a | b", true],
     ["git push --force || git push | a | b", true],
    ],
   },
   {
    cmd: "git push",
    unless: "foo || bar",
    probes: [
     ["git push || ".repeat(500) + "foo || bar ; git push --force", true],
     ["git push || ".repeat(1500) + "foo || bar ; git push --force", true],
     ["git push || ".repeat(1500) + "foo || bar", false],
     ['git push | echo "foo || bar"', true],
    ],
   },
   {
    cmd: "git push",
    unless: "foo; bar",
    probes: [
     ["git push ; ".repeat(500) + "foo; bar & git push --force", true],
     ["git push ; ".repeat(1500) + "foo; bar & git push --force", true],
     ["git push ; ".repeat(1500) + "foo; bar", false],
    ],
   },
   {
    cmd: "git push",
    unless: "foo && bar",
    probes: [
     ["git push && ".repeat(500) + "foo && bar ; git push --force", true],
     ["git push && ".repeat(1500) + "foo && bar ; git push --force", true],
     ["git push && ".repeat(1500) + "foo && bar", false],
     ["git push & echo 'foo && bar'", true],
    ],
   },
   {
    cmd: "ls",
    unless: "a | b",
    probes: [
     ["ls | ".repeat(3500) + "a | b ; ls -la", true],
     ["(ls ".repeat(4500) + "a | b ; ls -la", true],
     ["ls | ".repeat(3500) + "a | b", false],
    ],
   },
   {
    cmd: "git commit",
    unless: "--signoff",
    probes: [
     ["(git commit ".repeat(4500) + "--signoff ; git commit", true],
     ['(git commit "a|b" '.repeat(1100) + "--signoff ; git commit", true],
     ['git commit -m "fix: a | b" --signoff', false],
     ['git commit -m "fix: a; b" --signoff', false],
     ['git commit -m "fix: a & b" --signoff', false],
     ["git commit -m 'fix: a && b' --signoff", false],
     ['git commit -m "fix: \\"a | b\\"" --signoff', false],
     ['git commit -m "fix: a | b"', true],
     ['git commit -m "--signoff"', true],
     ["git commit --force ; git commit --signoff", true],
    ],
   },
  ];

  for (const gc of guardScaleCases) {
   const sk = `---\nname: r8-guard\ndescription: r8-guard.\n---\n\n<!-- reflex:guard command="${gc.cmd}" unless="${gc.unless}" body="Require ${gc.unless}." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`;
   const res = compileSkill(sk, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   const blockFile = Object.entries(res.files).find(([k]) => k.startsWith("block-"))![1];
   const rule = parseReflex(blockFile, "block.md", "pack");
   if ("message" in rule || rule.match.kind !== "regex") throw new Error("expected regex rule");
   expect(rule.match.source.length).toBeLessThanOrEqual(300);
   for (const [cmd, expBlock] of gc.probes) {
    const t0 = performance.now();
    const out = evaluate([rule], { event: "tool", fields: { tool: "bash", command: cmd } }, cfg);
    const dt = performance.now() - t0;
    expect(Boolean(out.block)).toBe(expBlock);
    expect(dt).toBeLessThan(25);
    const t1 = performance.now();
    const hit = rule.match.regex.test(cmd.slice(0, 20_000));
    const dt1 = performance.now() - t1;
    expect(hit).toBe(expBlock);
    expect(dt1).toBeLessThan(25);
   }
  }

  // 2. Orthogonal 6-separator delimiter isolation matrix (including --ir newline)
  for (const mc of [
   {
    unless: "a && b; c",
    allow: ["git push && a && b; c"],
    block: ["git push | echo a && b; c", "git push\necho a && b; c", "git push & echo a && b; c"],
   },
   {
    unless: "a | b; c",
    allow: ["git push | a | b; c"],
    block: ["git push || echo a | b; c", "git push & echo a | b; c", "git push\necho a | b; c"],
   },
   {
    unless: "a & b | c",
    allow: ["git push & a & b | c"],
    block: ["git push && echo a & b | c", "git push || echo a & b | c", "git push ; echo a & b | c"],
   },
  ]) {
   const sk = `---\nname: r8-matrix\ndescription: r8-matrix.\n---\n\n<!-- reflex:guard command="git push" unless="${mc.unless}" body="Require ${mc.unless}." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`;
   const res = compileSkill(sk, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   const rule = parseReflex(res.files["block-01-git-push.md"]!, "block.md", "pack");
   if ("message" in rule) throw new Error(rule.message);
   for (const a of mc.allow) expect(evaluate([rule], { event: "tool", fields: { tool: "bash", command: a } }, cfg).block).toBeUndefined();
   for (const b of mc.block) expect(evaluate([rule], { event: "tool", fields: { tool: "bash", command: b } }, cfg).block).toBeDefined();
  }
  const nlSkill = "---\nname: r8-nl\ndescription: r8-nl.\n---\n\nNever run `git push` unless:\na\nb\n\n1. Run `bun test`.\n";
  const nlRes = compileSkill(nlSkill, "SKILL.md", {
   mode: "ir",
   state: "active",
   ir: {
    trigger: ["r8-nl"],
    steps: [{ name: "t", command: "bun test", idempotent: true, body: "Run bun test.", cites: [10] }],
    done: { body: "Done.", cites: [10] },
    blocks: [{ command: "git push", unless: "a\nb", body: "Require newline unless.", cites: [6, 7, 8] }],
    moments: [],
    residual: [],
   },
  });
  expect(nlRes.report.admitted).toBe(true);
  const nlRule = parseReflex(nlRes.files["block-01-git-push.md"]!, "block.md", "pack");
  if ("message" in nlRule) throw new Error(nlRule.message);
  expect(evaluate([nlRule], { event: "tool", fields: { tool: "bash", command: "git push\na\nb" } }, cfg).block).toBeUndefined();
  expect(evaluate([nlRule], { event: "tool", fields: { tool: "bash", command: "git push ; echo a\nb" } }, cfg).block).toBeDefined();

  // 3. Repeated-core scale on step.ok requires, quoted requires (including openQ), MAX_REGEX <= 300 on qflags, and PartB.5
  const stepCases: Array<{
   name: string;
   stepLine: string;
   probes: Array<[string, boolean]>;
  }> = [
   {
    name: "r8-echo-pipe-scale",
    stepLine: '<!-- reflex:step name=pipe command="echo a | cat" requires="a | cat" idempotent=true body="Run echo a | cat." -->',
    probes: [
     ["echo a | ".repeat(500) + "echo a | cat", true],
     ["echo a | ".repeat(2000) + "echo a | cat", true],
     ["(echo a ".repeat(2400) + " | echo a | cat", true],
     ["echo a | ".repeat(2000) + "echo a | x", false],
    ],
   },
   {
    name: "r8-push-pipe-req",
    stepLine: '<!-- reflex:step name=push command="git push" requires="a | b" idempotent=true body="Run git push a | b." -->',
    probes: [
     ["git push|".repeat(2000) + ";git push a | b", true],
     ["git push|".repeat(2000) + ";git push x", false],
     ["git push" + " | x".repeat(2000) + " | a | b", true],
    ],
   },
   {
    name: "r8-rg-n-req",
    stepLine: `<!-- reflex:step name=rg command='rg -n "foo|bar" src' requires="src" idempotent=true body='Run rg -n "foo|bar" src.' -->`,
    probes: [
     ['rg -n "foo|bar" src', true],
     ['(rg -n "foo|bar" '.repeat(1000) + '; rg -n "foo|bar" src', true],
     ['rg -n "foo|bar" other ; echo src', false],
    ],
   },
   {
    name: "r8-rg-e-req",
    stepLine: `<!-- reflex:step name=rge command='rg -e "a|c" foo' requires="foo" idempotent=true body='Run rg -e "a|c" foo.' -->`,
    probes: [
     ['rg -e "a|c" foo', true],
     ['rg -e "a|c" bar ; echo foo', false],
    ],
   },
   {
    name: "r8-grep-req",
    stepLine: `<!-- reflex:step name=grep command='grep -E "err|warn" log.txt && echo done' requires="log.txt" idempotent=true body='Run grep -E "err|warn" log.txt && echo done.' -->`,
    probes: [
     ['grep -E "err|warn" log.txt && echo done', true],
     ['grep -E "err|warn" other && echo done ; echo log.txt', false],
    ],
   },
   {
    name: "r8-jq-req",
    stepLine: `<!-- reflex:step name=jq command="jq -r '.foo | .bar' data.json" requires="data.json" idempotent=true body="Run jq -r '.foo | .bar' data.json." -->`,
    probes: [
     ["jq -r '.foo | .bar' data.json", true],
     ["jq -r '.foo | .bar' other ; echo data.json", false],
    ],
   },
   {
    name: "r8-qflags",
    stepLine: `<!-- reflex:step name=qflags command='rg "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l' requires="wc -l" idempotent=true body='Run rg "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l.' -->`,
    probes: [
     ['rg "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l', true],
     ['(rg "a|b" '.repeat(1500) + '; rg "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l', true],
     ['rg "a|b" --count --hidden src | grep -E "x|y" --color=never', false],
    ],
   },
   {
    name: "r8-qflags-e",
    stepLine: `<!-- reflex:step name=qflagse command='rg -e "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l' requires="wc -l" idempotent=true body='Run rg -e "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l.' -->`,
    probes: [
     ['rg -e "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l', true],
     ['rg -e "a|b" --count --hidden src | grep -E "x|y" --color=never', false],
    ],
   },
   {
    name: "r8-partb5",
    stepLine: `<!-- reflex:step name=partb5 command='echo "a \\"&&\\" b" | cat' idempotent=true body='Run echo "a \\"&&\\" b" | cat.' -->`,
    probes: [
     ['echo "a \\"&&\\" b" | cat', true],
     ['echo "a \\"&&\\" b" && cat', false],
    ],
   },
  ];
  for (const sc of stepCases) {
   const res = compileSkill(`---\nname: ${sc.name}\ndescription: ${sc.name}.\n---\n\n${sc.stepLine}\n`, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   const cm = flowOf(res.files).flow.steps.find((s) => s.name.startsWith("s1-"))!.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cm.source.length).toBeLessThanOrEqual(300);
   for (const [cmd, expHit] of sc.probes) {
    const t0 = performance.now();
    expect(matcherHits(cm, { tool: "bash", command: cmd }, "command")).toBe(expHit);
    expect(performance.now() - t0).toBeLessThan(25);
   }
  }

  // openQ tail: quoted separators before quoted requires (e.g. rg -e "a|b" -m 'fix: foo' requires="fix:")
  const openQRes = compileSkill(
   `---\nname: r8-openq\ndescription: r8-openq.\n---\n\nRun \`rg -e "a|b" -m 'fix: foo'\`.\n`,
   "SKILL.md",
   {
    mode: "ir",
    state: "active",
    ir: {
     trigger: ["r8-openq"],
     steps: [{ name: "rgfix", command: `rg -e "a|b" -m 'fix: foo'`, requires: "fix:", idempotent: true, body: `Run rg -e "a|b" -m 'fix: foo'.`, cites: [6] }],
     done: { body: "Done.", cites: [6] },
     blocks: [],
     moments: [],
     residual: [],
    },
   },
  );
  expect(openQRes.report.admitted).toBe(true);
  const oqMatcher = flowOf(openQRes.files).flow.steps.find((s) => s.name === "s1-rgfix")!.ok[0]!.when.find((w) => w.field === "command")!;
  expect(oqMatcher.source.length).toBeLessThanOrEqual(300);
  expect(matcherHits(oqMatcher, { tool: "bash", command: `rg -e "a|b" -m 'fix: foo'` }, "command")).toBe(true);
  expect(matcherHits(oqMatcher, { tool: "bash", command: `rg -e "a|b" -m 'other' ; echo fix:` }, "command")).toBe(false);
  expect(matcherHits(oqMatcher, { tool: "bash", command: `(rg -e "a|b" `.repeat(1000) + `; rg -e "a|b" -m 'fix: foo'` }, "command")).toBe(true);
 });

 test("Round 9: stopAtCore+allowLParen mutual exclusion, cmdEndBnd (?! [\\w-]), strictly-quoted requires, unquoted quote-awareness + flag reordering, and fallbackReqSegIdx", () => {
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };

  // Defect 1: segWildFor excludes '(' when stopAtCore && allowLParen are both true (< 25ms at n=500..1400)
  for (const dc of [
   {
    name: "r9-echo-lparen",
    stepLine: '<!-- reflex:step name=s command="echo (a) -n" requires="x | y" idempotent=true body="Run echo (a) -n x | y." -->',
    probes: [
     ["(echo (a) -n ".repeat(500) + "; echo (a) -n x | y", true],
     ["(echo (a) -n ".repeat(1400) + "; echo (a) -n x | y", true],
     ["(echo (a) -n ".repeat(1000) + "; echo (a) -n x", false],
    ] as Array<[string, boolean]>,
   },
   {
    name: "r9-py-lparen",
    stepLine: `<!-- reflex:step name=py command='python -c "print(1)" foo' requires="foo" idempotent=true body='Run python -c "print(1)" foo.' -->`,
    probes: [
     ['(python -c "print(1)" '.repeat(890) + ';python -c "print(1)" foo', true],
     ['(python -c "print(1)" '.repeat(1000) + "bar", false],
    ] as Array<[string, boolean]>,
   },
   {
    name: "r9-py-multi",
    stepLine: `<!-- reflex:step name=pym command='python -c "print(1)" bar | cat' requires="bar | cat" idempotent=true body='Run python -c "print(1)" bar | cat.' -->`,
    probes: [
     ['(python -c "print(1)" '.repeat(800) + '; python -c "print(1)" bar | cat', true],
     ['(python -c "print(1)" '.repeat(800) + '; python -c "print(1)" bar && cat', false],
    ] as Array<[string, boolean]>,
   },
  ]) {
   const res = compileSkill(`---\nname: ${dc.name}\ndescription: ${dc.name}.\n---\n\n${dc.stepLine}\n`, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   const cm = flowOf(res.files).flow.steps.find((s) => s.name.startsWith("s1-"))!.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cm.source.length).toBeLessThanOrEqual(300);
   for (const [cmd, expHit] of dc.probes) {
    const t0 = performance.now();
    expect(matcherHits(cm, { tool: "bash", command: cmd }, "command")).toBe(expHit);
    expect(performance.now() - t0).toBeLessThan(25);
   }
  }

  // Defect 2: cmdEndBnd uses (?![\w-]) so hyphenated subcommands/flags are never falsely blocked
  const forceGuardSkill = "---\nname: r9-force\ndescription: r9-force.\n---\n\n- Never run `git push --force`.\n1. Run `bun test`.\n";
  const fgRes = compileSkill(forceGuardSkill, "SKILL.md", { state: "active" });
  expect(fgRes.report.admitted).toBe(true);
  const fgRule = parseReflex(Object.entries(fgRes.files).find(([k]) => k.startsWith("block-"))![1], "block.md", "pack");
  if ("message" in fgRule) throw new Error(fgRule.message);
  expect(evaluate([fgRule], { event: "tool", fields: { tool: "bash", command: "git push --force-with-lease" } }, cfg).block).toBeUndefined();
  expect(evaluate([fgRule], { event: "tool", fields: { tool: "bash", command: "git push --force" } }, cfg).block).toBeDefined();
  expect(evaluate([fgRule], { event: "tool", fields: { tool: "bash", command: "git push --force origin main" } }, cfg).block).toBeDefined();

  const npmGuardSkill = `---\nname: r9-npm\ndescription: r9-npm.\n---\n\n<!-- reflex:guard command="npm run test" body="Never run npm run test." -->\n1. Run \`bun test\`.\n`;
  const ngRes = compileSkill(npmGuardSkill, "SKILL.md", { state: "active" });
  expect(ngRes.report.admitted).toBe(true);
  const ngRule = parseReflex(ngRes.files["block-01-npm-run-test.md"]!, "block.md", "pack");
  if ("message" in ngRule) throw new Error(ngRule.message);
  expect(evaluate([ngRule], { event: "tool", fields: { tool: "bash", command: "npm run test-e2e" } }, cfg).block).toBeUndefined();
  expect(evaluate([ngRule], { event: "tool", fields: { tool: "bash", command: "npm run test" } }, cfg).block).toBeDefined();

  // Defect 3: strictly-quoted requires containing | must not unlock unquoted pipe bypasses
  const rgQuotedReq = compileSkill(
   `---\nname: r9-rg-qreq\ndescription: r9-rg-qreq.\n---\n\n<!-- reflex:step name=rg command='rg -n "a|b" src' requires="a|b" idempotent=true body='Run rg -n "a|b" src.' -->\n`,
   "SKILL.md",
   { state: "active" },
  );
  expect(rgQuotedReq.report.admitted).toBe(true);
  const rgCm = flowOf(rgQuotedReq.files).flow.steps.find((s) => s.name === "s1-rg")!.ok[0]!.when.find((w) => w.field === "command")!;
  expect(matcherHits(rgCm, { tool: "bash", command: 'rg -n "a|b" src' }, "command")).toBe(true);
  expect(matcherHits(rgCm, { tool: "bash", command: 'rg -n "x" src | a|b' }, "command")).toBe(false);
  expect(matcherHits(rgCm, { tool: "bash", command: 'rg -n "x" src && a|b' }, "command")).toBe(false);
  expect(matcherHits(rgCm, { tool: "bash", command: 'rg -n "x" src ; a|b' }, "command")).toBe(false);

  // Defect 4: unquoted templates default to quote-aware + flag reordering within MAX_REGEX <= 300
  for (const uc of [
   {
    name: "r9-unq-req",
    stepLine: '<!-- reflex:step name=c command="git commit" requires="--signoff" idempotent=false body="Commit." -->',
    good: ['git commit -m "fix: a|b" --signoff', "git commit --signoff"],
    bad: ['git commit -m "--signoff"', 'git commit -m "fix: a|b"'],
   },
   {
    name: "r9-unq-fix",
    stepLine: '<!-- reflex:step name=c command="git commit" requires="fix: " idempotent=false body="Commit fix: ." -->',
    good: ['git commit -m "fix: a|b"', 'git commit -m "a|b" -m "fix: ok"'],
    bad: ['git commit -m "feat: a|b"'],
   },
   {
    name: "r9-unq-flag",
    stepLine: '<!-- reflex:step name=c command="git commit --signoff" idempotent=false body="Commit." -->',
    good: ['git commit -m "fix: a|b" --signoff', "git commit --signoff"],
    bad: ['git commit -m "fix: a|b"', 'git commit -m "--signoff"'],
   },
   {
    name: "r9-unq-pr",
    stepLine: '<!-- reflex:step name=p command="gh pr create --draft" idempotent=false body="Open PR." -->',
    good: ['gh pr create --title "feat: a|b" --draft', "gh pr create --draft"],
    bad: ['gh pr create --title "feat: a|b"'],
   },
   {
    name: "r9-unq-multi",
    stepLine: '<!-- reflex:step name=cp command="git commit && git push" idempotent=false body="Commit and push." -->',
    good: ['git commit -m "fix: a|b" && git push', "git commit && git push"],
    bad: ['git commit -m "fix: a|b" | git push', 'git commit -m "fix: a|b"'],
   },
   {
    name: "r9-reord-3flag",
    stepLine: `<!-- reflex:step name=rg command='rg --count --hidden --color=never "a|b" src | grep -E "x|y" --color=never | wc -l' requires="wc -l" idempotent=true body='Run rg --count --hidden --color=never "a|b" src | grep -E "x|y" --color=never | wc -l.' -->`,
    good: [
     'rg --count --hidden --color=never "a|b" src | grep -E "x|y" --color=never | wc -l',
     'rg "a|b" --count --hidden --color=never src | grep -E "x|y" --color=never | wc -l',
    ],
    bad: ['rg "a|b" --count src | grep -E "x|y" --color=never | wc -l'],
   },
   {
    name: "r9-reord-4flag",
    stepLine: `<!-- reflex:step name=rg command='rg --count --hidden --color=never --no-ignore "a|b" src | grep -E "x|y" --color=never | wc -l' requires="wc -l" idempotent=true body='Run rg --count --hidden --color=never --no-ignore "a|b" src | grep -E "x|y" --color=never | wc -l.' -->`,
    good: [
     'rg --count --hidden --color=never --no-ignore "a|b" src | grep -E "x|y" --color=never | wc -l',
     'rg "a|b" --count --hidden --color=never --no-ignore src | grep -E "x|y" --color=never | wc -l',
    ],
    bad: ['rg "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l'],
   },
   {
    name: "r9-reord-4flag-chain",
    stepLine: `<!-- reflex:step name=rg command='rg -e "a|b" --count --hidden --no-ignore --follow src | grep -E "x|y" --color=never | wc -l' requires="wc -l" idempotent=true body='Run rg -e "a|b" --count --hidden --no-ignore --follow src | grep -E "x|y" --color=never | wc -l.' -->`,
    good: [
     'rg -e "a|b" --count --hidden --no-ignore --follow src | grep -E "x|y" --color=never | wc -l',
     'rg -e "a|b" src --count --hidden --no-ignore --follow | grep -E "x|y" --color=never | wc -l',
    ],
    bad: ['rg -e "a|b" --count --hidden --no-ignore src | grep -E "x|y" --color=never | wc -l'],
   },
  ]) {
   const res = compileSkill(`---\nname: ${uc.name}\ndescription: ${uc.name}.\n---\n\n${uc.stepLine}\n`, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   const cm = flowOf(res.files).flow.steps.find((s) => s.name.startsWith("s1-"))!.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cm.source.length).toBeLessThanOrEqual(300);
   for (const g of uc.good) expect(matcherHits(cm, { tool: "bash", command: g }, "command")).toBe(true);
   for (const b of uc.bad) expect(matcherHits(cm, { tool: "bash", command: b }, "command")).toBe(false);
  }

  // Defect 5: multi-segment fallbackReqSegIdx prefers STATE_CHANGING segment over trailing echo
  const ceIr: IR = {
   trigger: ["r9-ce"],
   steps: [{ name: "ce", command: "git commit && echo done", requires: "--signoff", idempotent: false, body: "Commit with git commit && echo done (--signoff).", cites: [1] }],
   done: { body: "Done.", cites: [1] },
   blocks: [],
   moments: [],
   residual: [],
  };
  const ceLowered = lower(ceIr, "r9-ce", "a".repeat(64), "active");
  const ceCm = flowOf(ceLowered.files).flow.steps.find((s) => s.name === "s1-ce")!.ok[0]!.when.find((w) => w.field === "command")!;
  expect(ceCm.source.length).toBeLessThanOrEqual(300);
  expect(matcherHits(ceCm, { tool: "bash", command: "git commit --signoff && echo done" }, "command")).toBe(true);
  expect(matcherHits(ceCm, { tool: "bash", command: 'git commit -m "fix: a|b" --signoff && echo done' }, "command")).toBe(true);
  expect(matcherHits(ceCm, { tool: "bash", command: "git commit && echo done --signoff" }, "command")).toBe(false);
  expect(matcherHits(ceCm, { tool: "bash", command: 'git commit -m "--signoff" && echo done' }, "command")).toBe(false);

  const midIr: IR = {
   trigger: ["r9-mid"],
   steps: [{ name: "mid", command: "echo prep && git commit && echo done", requires: "--signoff", idempotent: false, body: "Commit with --signoff.", cites: [1] }],
   done: { body: "Done.", cites: [1] },
   blocks: [],
   moments: [],
   residual: [],
  };
  const midCm = flowOf(lower(midIr, "r9-mid", "a".repeat(64), "active").files).flow.steps.find((s) => s.name === "s1-mid")!.ok[0]!.when.find((w) => w.field === "command")!;
  expect(matcherHits(midCm, { tool: "bash", command: 'echo prep && git commit -m "fix: a|b" --signoff && echo done' }, "command")).toBe(true);
  expect(matcherHits(midCm, { tool: "bash", command: "echo prep && git commit && echo done --signoff" }, "command")).toBe(false);

  const nonScIr: IR = {
   trigger: ["r9-nonsc"],
   steps: [{ name: "nonsc", command: "echo prep && bun test", requires: "--bail", idempotent: true, body: "Run echo prep && bun test.", cites: [1] }],
   done: { body: "Done.", cites: [1] },
   blocks: [],
   moments: [],
   residual: [],
  };
  const nonScCm = flowOf(lower(nonScIr, "r9-nonsc", "a".repeat(64), "active").files).flow.steps.find((s) => s.name === "s1-nonsc")!.ok[0]!.when.find((w) => w.field === "command")!;
  expect(matcherHits(nonScCm, { tool: "bash", command: "echo prep && bun test --bail" }, "command")).toBe(true);
  expect(matcherHits(nonScCm, { tool: "bash", command: "echo prep --bail && bun test" }, "command")).toBe(false);

  // Multi-segment requires synthesis in shadow-safety admits cleanly without skipShadowSafety: true
  for (const sc of [
   {
    name: "r9-ce-compile",
    stepLine: '<!-- reflex:step name=ce command="git commit && echo done" requires="--signoff" idempotent=false body="Commit and echo." -->',
   },
   {
    name: "r9-mid-compile",
    stepLine: '<!-- reflex:step name=mid command="echo prep && git commit && echo done" requires="--signoff" idempotent=false body="Commit with --signoff." -->',
   },
   {
    name: "r9-nonsc-compile",
    stepLine: '<!-- reflex:step name=nonsc command="echo prep && bun test" requires="--bail" idempotent=true body="Run echo prep && bun test." -->',
   },
   {
    name: "r9-sep-req-compile",
    stepLine: '<!-- reflex:step name=sepreq command="git commit && echo done" requires="&& echo verified" idempotent=false body="Commit and verify." -->',
   },
  ]) {
   const compiled = compileSkill(`---\nname: ${sc.name}\ndescription: ${sc.name}.\n---\n\n${sc.stepLine}\n`, "SKILL.md", { state: "active" });
   expect(compiled.report.admitted).toBe(true);
   expect(compiled.report.problems).toEqual([]);
   expect(compiled.report.shadowSafety?.passed).toBe(true);
   expect(compiled.report.shadowSafety?.pass2Done).toBe(true);
   expect(compiled.report.shadowSafety?.pass2FalseBlockCount).toBe(0);
  }
 });

 test("Round 10: b.unless '(' cross-scope isolation + ReDoS, buildMulti <=300, multi-seg separator requires, citesHold unescaping, act: (?![\\w-]), b.unless openQuoteTail, and pattern '|'", () => {
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };

  // 1. b.unless '(' cross-scope isolation + ReDoS < 25ms (both without '(' and with '(' in cmd)
  for (const gc of [
   {
    name: "r10-guard-commit",
    cmd: "git commit",
    unless: "--signoff",
    block: [
     "git commit --force (git commit --signoff",
     "git commit --force ; git commit --signoff",
     "(git commit ".repeat(4500) + "--signoff ; git commit",
     "(git commit ".repeat(4500),
    ],
    allow: ["git commit --signoff", 'git commit -m "fix: a | b" --signoff'],
   },
   {
    name: "r10-guard-echo-lparen",
    cmd: "echo (a)",
    unless: "--ok",
    block: [
     "echo (a) (echo (a) --ok",
     "echo (a) ; echo (a) --ok",
     "(echo (a) ".repeat(1500) + "--ok",
     "(echo (a) ".repeat(1500) + "--ok ; echo (a)",
     "echo (a) ".repeat(1500),
     "echo (a) (b) ".repeat(1500),
    ],
    allow: ["echo (a) --ok", "echo (a) (foo) --ok"],
   },
  ]) {
   const sk = `---\nname: ${gc.name}\ndescription: ${gc.name}.\n---\n\n<!-- reflex:guard command="${gc.cmd}" unless="${gc.unless}" body="Require ${gc.unless}." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`;
   const res = compileSkill(sk, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   const blockFile = Object.entries(res.files).find(([k]) => k.startsWith("block-"))![1];
   const rule = parseReflex(blockFile, "block.md", "pack");
   if ("message" in rule || rule.match.kind !== "regex") throw new Error("expected regex rule");
   expect(rule.match.source.length).toBeLessThanOrEqual(300);
   for (const cmd of gc.block) {
    const t0 = performance.now();
    expect(Boolean(evaluate([rule], { event: "tool", fields: { tool: "bash", command: cmd } }, cfg).block)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(25);
   }
   for (const cmd of gc.allow) {
    const t0 = performance.now();
    expect(Boolean(evaluate([rule], { event: "tool", fields: { tool: "bash", command: cmd } }, cfg).block)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(25);
   }
  }

  // 2. buildMulti removes duplicate (?=${segCore}) so 2-seg flagged command + requires fits <= 300
  const r10MultiFlag = compileSkill(
   `---\nname: r10-multi-flag\ndescription: r10-multi-flag.\n---\n\n<!-- reflex:step name=c command="git commit --signoff --no-verify && git push --force-with-lease --set-upstream" requires="fix: " idempotent=false body="Commit and push." -->\n`,
   "SKILL.md",
   { state: "active" },
  );
  expect(r10MultiFlag.report.admitted).toBe(true);
  expect(r10MultiFlag.report.problems).toEqual([]);
  expect(r10MultiFlag.report.shadowSafety?.passed).toBe(true);
  const mfCm = flowOf(r10MultiFlag.files).flow.steps.find((s) => s.name === "s1-c")!.ok[0]!.when.find((w) => w.field === "command")!;
  expect(mfCm.source.length).toBeLessThanOrEqual(300);
  expect(matcherHits(mfCm, { tool: "bash", command: 'git commit -m "fix: ok" --signoff --no-verify && git push --force-with-lease --set-upstream' }, "command")).toBe(true);
  expect(matcherHits(mfCm, { tool: "bash", command: 'git commit --no-verify --signoff -m "fix: ok" && git push --set-upstream --force-with-lease' }, "command")).toBe(true);
  expect(matcherHits(mfCm, { tool: "bash", command: 'git commit -m "feat: ok" --signoff --no-verify && git push --force-with-lease --set-upstream' }, "command")).toBe(false);
  expect(matcherHits(mfCm, { tool: "bash", command: 'git commit -m "fix: ok" --signoff && git push --force-with-lease --set-upstream' }, "command")).toBe(false);

  // 3. Multi-segment unlocated separator-containing requires (all 6 cases + ReDoS < 25ms)
  for (const sc of [
   {
    name: "r10-ms-1",
    cmd: "git commit && echo done",
    req: "x | y",
    good: ["git commit x | y && echo done", 'git commit -m "fix: a|b" x | y && echo done'],
    bad: ["git commit && echo done", 'git commit -m "x | y" && echo done', "git commit x | y | ".repeat(1500) + "echo done", "echo foo | ".repeat(1500)],
   },
   {
    name: "r10-ms-2",
    cmd: "echo prep && git commit",
    req: "x | y",
    good: ["echo prep && git commit x | y", 'echo prep && git commit -m "fix: a|b" x | y'],
    bad: ["echo prep x | y && git commit", "echo prep && git commit"],
   },
   {
    name: "r10-ms-3",
    cmd: "echo prep && git commit",
    req: "| wc -l",
    good: ["echo prep && git commit | wc -l", 'echo prep && git commit -m "a|b" | wc -l'],
    bad: ["echo prep && git commit"],
   },
   {
    name: "r10-ms-4",
    cmd: "echo prep && git commit && echo done",
    req: "x | y",
    good: ["echo prep && git commit x | y && echo done", 'echo prep && git commit -m "fix: a|b" x | y && echo done'],
    bad: ["echo prep && git commit && echo done", "echo prep x | y && git commit && echo done", "echo prep && git commit x | y | ".repeat(1200)],
   },
   {
    name: "r10-ms-5",
    cmd: "echo prep && git commit && echo done",
    req: "&& echo verified",
    good: ["echo prep && git commit && echo done && echo verified", 'echo prep && git commit -m "fix: a|b" && echo done && echo verified'],
    bad: ["echo prep && git commit && echo done"],
   },
   {
    name: "r10-ms-6",
    cmd: "git commit && git commit",
    req: "&& echo verified",
    good: ["git commit && git commit && echo verified", 'git commit -m "a|b" && git commit && echo verified'],
    bad: ["git commit && git commit"],
   },
  ]) {
   const res = compileSkill(
    `---\nname: ${sc.name}\ndescription: ${sc.name}.\n---\n\n<!-- reflex:step name=c command="${sc.cmd}" requires="${sc.req}" idempotent=false body="Run ${sc.cmd} ${sc.req}." -->\n`,
    "SKILL.md",
    { state: "active" },
   );
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   const cm = flowOf(res.files).flow.steps.find((s) => s.name === "s1-c")!.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cm.source.length).toBeLessThanOrEqual(300);
   for (const g of sc.good) expect(matcherHits(cm, { tool: "bash", command: g }, "command")).toBe(true);
   for (const b of sc.bad) {
    const t0 = performance.now();
    expect(matcherHits(cm, { tool: "bash", command: b }, "command")).toBe(false);
    expect(performance.now() - t0).toBeLessThan(25);
   }
  }

  // 4. citesHold unescapes \" and \' on cited directive lines
  for (const dc of [
   { name: "r10-cite-py", line: '<!-- reflex:step name=py command="python -c \\"print(1)\\"" idempotent=true body="Run python." -->' },
   { name: "r10-cite-rg", line: '<!-- reflex:step name=rg command="rg -n \\"a|b\\" src" requires="\\"a|b\\"" idempotent=true body="Run rg." -->' },
   { name: "r10-cite-gd", line: '<!-- reflex:guard command="python -c \\"os.system\\"" body="Never call os.system." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Test." -->' },
   { name: "r10-cite-un", line: '<!-- reflex:guard command="git commit" unless="\\"fix:\\"" body="Must include fix:." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Test." -->' },
  ]) {
   const res = compileSkill(`---\nname: ${dc.name}\ndescription: ${dc.name}.\n---\n\n${dc.line}\n`, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
  }

  // 5. buildFlowFile act: uses (?![\w-]) instead of \b
  const actRes = compileSkill(
   `---\nname: r10-act-bnd\ndescription: r10-act-bnd.\n---\n\n<!-- reflex:step name=s1 command="npm run test" idempotent=false body="Run npm run test." -->\n<!-- reflex:step name=s2 command="npm run test-e2e" idempotent=false body="Run npm run test-e2e." -->\n`,
   "SKILL.md",
   { state: "active" },
  );
  expect(actRes.report.admitted).toBe(true);
  expect(actRes.files["r10-act-bnd.md"]).toContain("act: command~(?:^|[\\n;&|(]\\s*)(?:npm\\s+run\\s+test)(?![\\w-])");

  // 6. b.unless openQuoteTail for non-flag literals + ReDoS < 25ms
  const oqGuardRes = compileSkill(
   `---\nname: r10-unless-oq\ndescription: r10-unless-oq.\n---\n\n<!-- reflex:guard command="git commit" unless="fix:" body="Include fix:." -->\n<!-- reflex:step name=c command='git commit -m "fix: msg"' requires="fix:" idempotent=false body="Commit fix:." -->\n`,
   "SKILL.md",
   { state: "active" },
  );
  expect(oqGuardRes.report.admitted).toBe(true);
  expect(oqGuardRes.report.shadowSafety?.passed).toBe(true);
  const oqRule = parseReflex(oqGuardRes.files["block-01-git-commit.md"]!, "block.md", "pack");
  if ("message" in oqRule || oqRule.match.kind !== "regex") throw new Error("expected regex rule");
  expect(Boolean(evaluate([oqRule], { event: "tool", fields: { tool: "bash", command: 'git commit -m "fix: msg"' } }, cfg).block)).toBe(false);
  expect(Boolean(evaluate([oqRule], { event: "tool", fields: { tool: "bash", command: 'git commit -m "feat: msg"' } }, cfg).block)).toBe(true);
  expect(Boolean(evaluate([oqRule], { event: "tool", fields: { tool: "bash", command: 'git commit -m "wip" ; echo fix:' } }, cfg).block)).toBe(true);
  for (const stress of ["git commit " + '-m "a" '.repeat(1500), 'git commit -m "' + "a ".repeat(7500) + '"']) {
   const t0 = performance.now();
   expect(Boolean(evaluate([oqRule], { event: "tool", fields: { tool: "bash", command: stress } }, cfg).block)).toBe(true);
   expect(performance.now() - t0).toBeLessThan(25);
  }

  // 7. Intra-word pattern '|' in unlocated requires must not unlock unquoted pipes
  for (const pc of [
   { name: "r10-pat-rg", cmd: "rg -n", req: "a|b", good: 'rg -n "a|b" src', bad: ['rg -n "x" src | a|b', 'rg -n "x" src && a|b'] },
   { name: "r10-pat-commit", cmd: "git commit", req: "fix: a|b", good: 'git commit -m "fix: a|b"', bad: ['git commit -m "wip" | echo fix: a|b'] },
  ]) {
   const res = compileSkill(
    `---\nname: ${pc.name}\ndescription: ${pc.name}.\n---\n\n<!-- reflex:step name=s command="${pc.cmd}" requires="${pc.req}" idempotent=true body="Run ${pc.cmd} ${pc.req}." -->\n`,
    "SKILL.md",
    { state: "active" },
   );
   expect(res.report.admitted).toBe(true);
   const cm = flowOf(res.files).flow.steps.find((s) => s.name === "s1-s")!.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cm.source.length).toBeLessThanOrEqual(300);
   expect(matcherHits(cm, { tool: "bash", command: pc.good }, "command")).toBe(true);
   for (const b of pc.bad) expect(matcherHits(cm, { tool: "bash", command: b }, "command")).toBe(false);
  }
 });

 test("Round 11: hasShellSepOp intra-word '|' on piped cmds + leading/unspaced seps + b.unless stripQuoted/hasShellSepOp + ReDoS < 25ms", () => {
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };

  // 1. Step requires: intra-word '|'/'&' on pipe commands + leading/unspaced/single-side-spaced separators
  for (const sc of [
   {
    name: "r11-rg-head",
    cmd: "rg -n src | head",
    req: "a|b",
    good: ["rg -n src | head a|b", 'rg -n src | head "a|b"'],
    bad: ['rg -n "x" src | head | echo a|b', "rg -n src | head | a|b"],
   },
   {
    name: "r11-rg-wc",
    cmd: "rg -n src | wc -l",
    req: "a|b",
    good: ["rg -n src | wc -l a|b", 'rg -n src | wc -l "a|b"'],
    bad: ["rg -n src | wc -l | a|b", 'rg -n "x" src | wc -l | echo a|b'],
   },
   {
    name: "r11-commit-tee",
    cmd: "git commit | tee log.txt",
    req: "fix: a|b",
    good: ['git commit -m "fix: a|b" | tee log.txt', "git commit fix: a|b | tee log.txt"],
    bad: [
     'git commit -m "wip" | echo fix: a|b | tee log.txt',
     "git commit fix: a|b | echo evil | tee log.txt",
     "git commit " + "fix: a|b ".repeat(1500) + "| tee log",
    ],
   },
   {
    name: "r11-commit-amp",
    cmd: "git commit | tee log.txt",
    req: "a&b",
    good: ['git commit -m "a&b" | tee log.txt'],
    bad: ['git commit -m "wip" | echo a&b | tee log.txt'],
   },
   {
    name: "r11-foo-semi-bar",
    cmd: "git commit && echo done",
    req: "foo; bar",
    good: ["git commit foo; bar && echo done"],
    bad: ["git commit && echo done", 'git commit -m "foo; bar" && echo done'],
   },
   {
    name: "r11-lead-pipe",
    cmd: "echo prep && git commit && echo done",
    req: "|wc -l",
    good: ["echo prep && git commit && echo done |wc -l"],
    bad: ['echo prep && git commit -m "|wc -l" && echo done', "echo prep && git commit && echo done"],
   },
   {
    name: "r11-lead-semi",
    cmd: "echo prep && git commit && echo done",
    req: ";echo ok",
    good: ["echo prep && git commit && echo done ;echo ok"],
    bad: ['echo prep && git commit -m ";echo ok" && echo done'],
   },
   {
    name: "r11-lead-and",
    cmd: "echo prep && git commit && echo done",
    req: "&&echo ok",
    good: ["echo prep && git commit && echo done &&echo ok"],
    bad: ['echo prep && git commit -m "&&echo ok" && echo done'],
   },
   {
    name: "r11-lead-or",
    cmd: "echo prep && git commit && echo done",
    req: "||echo ok",
    good: ["echo prep && git commit && echo done ||echo ok"],
    bad: ['echo prep && git commit -m "||echo ok" && echo done'],
   },
   {
    name: "r11-unspaced-semi",
    cmd: "echo prep && git commit && echo done",
    req: "x;y",
    good: ["echo prep && git commit x;y && echo done"],
    bad: ['echo prep && git commit -m "x;y" && echo done', "echo prep && git commit && echo done"],
   },
   {
    name: "r11-single-lead-pipe",
    cmd: "git commit",
    req: "|wc -l",
    good: ["git commit |wc -l"],
    bad: ['git commit -m "|wc -l"'],
   },
   {
    name: "r11-two-lead-and",
    cmd: "echo prep && git commit",
    req: "&&echo verified",
    good: ["echo prep && git commit &&echo verified"],
    bad: ['echo prep && git commit -m "&&echo verified"'],
   },
  ]) {
   const res = compileSkill(
    `---\nname: ${sc.name}\ndescription: ${sc.name}.\n---\n\n<!-- reflex:step name=c command="${sc.cmd}" requires="${sc.req}" idempotent=false body="Run ${sc.cmd} ${sc.req}." -->\n`,
    "SKILL.md",
    { state: "active" },
   );
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   const cm = flowOf(res.files).flow.steps.find((s) => s.name === "s1-c")!.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cm.source.length).toBeLessThanOrEqual(300);
   for (const g of sc.good) expect(matcherHits(cm, { tool: "bash", command: g }, "command")).toBe(true);
   for (const b of sc.bad) {
    const t0 = performance.now();
    expect(matcherHits(cm, { tool: "bash", command: b }, "command")).toBe(false);
    expect(performance.now() - t0).toBeLessThan(25);
   }
  }

  // 2. b.unless stripQuoted + hasShellSepOp + quoted '(' isolation + ReDoS < 25ms
  for (const gc of [
   {
    name: "r11-g-qpipe",
    cmd: "rg -n",
    unless: '"a|b"',
    allow: ['rg -n "a|b" src'],
    block: ['rg -n "x" src | echo "a|b"', 'rg -n "x" src ; echo "a|b"', "rg -n " + '"x" '.repeat(1500)],
   },
   {
    name: "r11-g-qsemi",
    cmd: "echo hi",
    unless: '"a;b"',
    allow: ['echo hi "a;b"'],
    block: ['echo hi ; echo "a;b"', 'echo hi | echo "a;b"'],
   },
   {
    name: "r11-g-pat-ab",
    cmd: "rg -n",
    unless: "a|b",
    allow: ['rg -n "a|b" src', "rg -n a|b src"],
    block: ['rg -n "x" src | echo a|b', 'rg -n "x" src ; echo a|b'],
   },
   {
    name: "r11-g-pat-foobar",
    cmd: "rg -n",
    unless: "foo|bar",
    allow: ['rg -n "foo|bar" src'],
    block: ['rg -n "x" src | echo foo|bar'],
   },
   {
    name: "r11-g-pat-commit",
    cmd: "git commit",
    unless: "fix: a|b",
    allow: ['git commit -m "fix: a|b"'],
    block: ['git commit -m "wip" | echo fix: a|b', 'git commit -m "wip" ; echo fix: a|b', "(git commit ".repeat(4500)],
   },
   {
    name: "r11-g-lead-pipe",
    cmd: "git commit",
    unless: "|wc -l",
    allow: ["git commit |wc -l"],
    block: ['git commit -m "|wc -l"'],
   },
   {
    name: "r11-g-qlparen",
    cmd: "git commit",
    unless: '"(ok)"',
    allow: ['git commit -m "(ok)"'],
    block: ['git commit --force (git commit "(ok)"', "(git commit ".repeat(4500) + '"(ok)" ; git commit'],
   },
  ]) {
   const res = compileSkill(
    `---\nname: ${gc.name}\ndescription: ${gc.name}.\n---\n\n<!-- reflex:guard command="${gc.cmd}" unless='${gc.unless}' body="Guard ${gc.cmd}." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    "SKILL.md",
    { state: "active" },
   );
   expect(res.report.admitted).toBe(true);
   const bf = Object.entries(res.files).find(([k]) => k.startsWith("block-"))![1];
   const rule = parseReflex(bf, "block.md", "pack");
   if ("message" in rule || rule.match.kind !== "regex") throw new Error("expected regex rule");
   expect(rule.match.source.length).toBeLessThanOrEqual(300);
   for (const a of gc.allow) expect(Boolean(evaluate([rule], { event: "tool", fields: { tool: "bash", command: a } }, cfg).block)).toBe(false);
   for (const b of gc.block) {
    const t0 = performance.now();
    expect(Boolean(evaluate([rule], { event: "tool", fields: { tool: "bash", command: b } }, cfg).block)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(25);
   }
  }
 });

 test("Round 12: operator-bounded single '|' / '&' in segWildFor & unlessStopSeps + multi-seg extraLit + MAX_REGEX<=300 + ReDoS < 25ms", () => {
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };

  // 1. Guards: intra-word '|' / '&' co-occurring with '||' / '&&' must not unlock unquoted '|' / '&' bypasses,
  //    while preserving |wc -l, &echo ok, a | b, a & b, and < 25ms ReDoS at n=1500..4500.
  for (const gc of [
   {
    name: "r12-g-or-intra-pipe",
    cmd: "git commit",
    unless: "a|b || c",
    allow: ["git commit a|b || c", 'git commit -m "wip" a|b || c'],
    block: [
     'git commit -m "wip" | echo a|b || c',
     'git commit -m "wip" & echo a|b || c',
     'git commit -m "wip" ; echo a|b || c',
     'git commit -m "a|b || c"',
     "(git commit ".repeat(4500),
     "git commit " + "a|b ".repeat(1500),
    ],
   },
   {
    name: "r12-g-and-intra-amp",
    cmd: "git commit",
    unless: "a&b && c",
    allow: ["git commit a&b && c", 'git commit -m "wip" a&b && c'],
    block: [
     'git commit -m "wip" & echo a&b && c',
     'git commit -m "wip" | echo a&b && c',
     'git commit -m "wip" ; echo a&b && c',
     'git commit -m "a&b && c"',
     "(git commit ".repeat(4500),
     "git commit " + "a&b ".repeat(1500),
    ],
   },
   {
    name: "r12-g-preserve-lead-pipe",
    cmd: "git commit",
    unless: "|wc -l",
    allow: ["git commit |wc -l"],
    block: ['git commit -m "|wc -l"', 'git commit -m "x" ; git commit |wc -l'],
   },
   {
    name: "r12-g-preserve-lead-amp",
    cmd: "git commit",
    unless: "&echo ok",
    allow: ["git commit &echo ok"],
    block: ['git commit -m "&echo ok"', 'git commit -m "x" && echo ok'],
   },
   {
    name: "r12-g-preserve-spaced-pipe",
    cmd: "git commit",
    unless: "a | b",
    allow: ["git commit a | b"],
    block: ["git commit a || b", 'git commit -m "a | b"', "git commit " + "x | ".repeat(1500)],
   },
   {
    name: "r12-g-preserve-spaced-amp",
    cmd: "git commit",
    unless: "a & b",
    allow: ["git commit a & b"],
    block: ["git commit a && b", 'git commit -m "a & b"', "git commit " + "x & ".repeat(1500)],
   },
  ]) {
   const res = compileSkill(
    `---\nname: ${gc.name}\ndescription: ${gc.name}.\n---\n\n<!-- reflex:guard command="${gc.cmd}" unless='${gc.unless}' body="Guard ${gc.cmd}." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    "SKILL.md",
    { state: "active" },
   );
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   const bf = Object.entries(res.files).find(([k]) => k.startsWith("block-"))![1];
   const rule = parseReflex(bf, "block.md", "pack");
   if ("message" in rule || rule.match.kind !== "regex") throw new Error("expected regex rule");
   expect(rule.match.source.length).toBeLessThanOrEqual(300);
   for (const a of gc.allow) {
    const t0 = performance.now();
    expect(Boolean(evaluate([rule], { event: "tool", fields: { tool: "bash", command: a } }, cfg).block)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(25);
   }
   for (const b of gc.block) {
    const t0 = performance.now();
    expect(Boolean(evaluate([rule], { event: "tool", fields: { tool: "bash", command: b } }, cfg).block)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(25);
   }
  }

  // 2. Steps: single-segment & multi-segment requires combining intra-word '|' / '&' with '||' / '&&' + preserved invariants
  for (const sc of [
   {
    name: "r12-s-or-intra-pipe",
    cmd: "git commit",
    req: "a|b || c",
    good: ["git commit a|b || c", 'git commit -m "wip" a|b || c'],
    bad: [
     'git commit -m "wip" | echo a|b || c',
     'git commit -m "wip" & echo a|b || c',
     'git commit -m "wip" ; echo a|b || c',
     'git commit -m "a|b || c"',
     "git commit " + "x | ".repeat(1500) + "a|b || c",
     "(git commit ".repeat(4500) + "a|b || c",
    ],
   },
   {
    name: "r12-s-and-intra-amp",
    cmd: "git commit",
    req: "a&b && c",
    good: ["git commit a&b && c", 'git commit -m "wip" a&b && c'],
    bad: [
     'git commit -m "wip" & echo a&b && c',
     'git commit -m "wip" | echo a&b && c',
     'git commit -m "wip" ; echo a&b && c',
     'git commit -m "a&b && c"',
     "git commit " + "x & ".repeat(1500) + "a&b && c",
     "(git commit ".repeat(4500) + "a&b && c",
    ],
   },
   {
    name: "r12-s-multi-or-intra-pipe",
    cmd: "git commit && echo done",
    req: "a|b || c",
    good: ["git commit a|b || c && echo done", 'git commit -m "wip" a|b || c && echo done'],
    bad: [
     'git commit -m "wip" | echo a|b || c && echo done',
     "git commit a|b || c | echo evil && echo done",
     "git commit " + "a|b || c ".repeat(1500),
     "git commit " + "x ".repeat(4500),
    ],
   },
   {
    name: "r12-s-multi-and-intra-amp",
    cmd: "git commit && echo done",
    req: "a&b && c",
    good: ["git commit a&b && c && echo done", 'git commit -m "wip" a&b && c && echo done'],
    bad: [
     'git commit -m "wip" & echo a&b && c && echo done',
     "git commit a&b && c & echo evil && echo done",
     "git commit " + "a&b && c ".repeat(1500),
    ],
   },
   {
    name: "r12-s-preserve-amp-echo",
    cmd: "git commit",
    req: "&echo ok",
    good: ["git commit &echo ok"],
    bad: ['git commit -m "&echo ok"', "git commit && echo ok"],
   },
   {
    name: "r12-s-preserve-spaced-amp",
    cmd: "git commit",
    req: "a & b",
    good: ["git commit a & b"],
    bad: ["git commit a && b", 'git commit -m "a & b"'],
   },
  ]) {
   const res = compileSkill(
    `---\nname: ${sc.name}\ndescription: ${sc.name}.\n---\n\n<!-- reflex:step name=c command="${sc.cmd}" requires="${sc.req}" idempotent=false body="Run ${sc.cmd} ${sc.req}." -->\n`,
    "SKILL.md",
    { state: "active" },
   );
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   const cm = flowOf(res.files).flow.steps.find((s) => s.name === "s1-c")!.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cm.source.length).toBeLessThanOrEqual(300);
   for (const g of sc.good) {
    const t0 = performance.now();
    expect(matcherHits(cm, { tool: "bash", command: g }, "command")).toBe(true);
    expect(performance.now() - t0).toBeLessThan(25);
   }
   for (const b of sc.bad) {
    const t0 = performance.now();
    expect(matcherHits(cm, { tool: "bash", command: b }, "command")).toBe(false);
    expect(performance.now() - t0).toBeLessThan(25);
   }
  }
 });

 test("Round 13: segWildFor disjoint pipe+or/amp+and ReDoS (<25ms n=26..4500), buildMulti unquoted '(', and fallback quoted-separator requires", () => {
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };

  // 1. segWildFor disjoint pipe+or / amp+and across single-seg, multi-seg, and b.unless
  for (const gc of [
   {
    name: "r13-g-pipe-or",
    cmd: "git commit",
    unless: "a | b || c",
    allow: ["git commit a | b || c", 'git commit -m "wip" a | b || c'],
    block: [
     'git commit -m "a | b || c"',
     "git commit " + "|| ".repeat(26),
     "git commit " + "|| ".repeat(1500),
     "git commit " + "| ".repeat(4500),
    ],
   },
   {
    name: "r13-g-amp-and",
    cmd: "git commit",
    unless: "a & b && c",
    allow: ["git commit a & b && c", 'git commit -m "wip" a & b && c'],
    block: [
     'git commit -m "a & b && c"',
     "git commit " + "&& ".repeat(26),
     "git commit " + "&& ".repeat(1500),
     "git commit " + "& ".repeat(4500),
    ],
   },
  ]) {
   const res = compileSkill(
    `---\nname: ${gc.name}\ndescription: ${gc.name}.\n---\n\n<!-- reflex:guard command="${gc.cmd}" unless='${gc.unless}' body="Guard ${gc.cmd}." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    "SKILL.md",
    { state: "active" },
   );
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   const bf = Object.entries(res.files).find(([k]) => k.startsWith("block-"))![1];
   const rule = parseReflex(bf, "block.md", "pack");
   if ("message" in rule || rule.match.kind !== "regex") throw new Error("expected regex rule");
   expect(rule.match.source.length).toBeLessThanOrEqual(300);
   for (const a of gc.allow) {
    const t0 = performance.now();
    expect(Boolean(evaluate([rule], { event: "tool", fields: { tool: "bash", command: a } }, cfg).block)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(25);
   }
   for (const b of gc.block) {
    const t0 = performance.now();
    expect(Boolean(evaluate([rule], { event: "tool", fields: { tool: "bash", command: b } }, cfg).block)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(25);
   }
  }

  for (const sc of [
   {
    name: "r13-s-1seg-pipe-or",
    cmd: "git commit",
    req: "a | b || c",
    good: ["git commit a | b || c"],
    bad: [
     'git commit -m "a | b || c"',
     "git commit " + "|| ".repeat(26),
     "git commit " + "|| ".repeat(1500),
     "git commit " + "| ".repeat(4500),
    ],
   },
   {
    name: "r13-s-1seg-or-pipe",
    cmd: "git commit",
    req: "a||b | c",
    good: ["git commit a||b | c"],
    bad: ["git commit " + "|| ".repeat(26), "git commit " + "|| ".repeat(1500)],
   },
   {
    name: "r13-s-1seg-amp-and",
    cmd: "git commit",
    req: "a & b && c",
    good: ["git commit a & b && c"],
    bad: [
     'git commit -m "a & b && c"',
     "git commit " + "&& ".repeat(26),
     "git commit " + "&& ".repeat(1500),
     "git commit " + "& ".repeat(4500),
    ],
   },
   {
    name: "r13-s-1seg-and-amp",
    cmd: "git commit",
    req: "a&&b & c",
    good: ["git commit a&&b & c"],
    bad: ["git commit " + "&& ".repeat(26), "git commit " + "&& ".repeat(1500)],
   },
   {
    name: "r13-s-2seg-pipe-or",
    cmd: "git commit && echo done",
    req: "a | b || c",
    good: ["git commit a | b || c && echo done"],
    bad: [
     'git commit -m "a | b || c" && echo done',
     "git commit " + "|| ".repeat(26) + "&& echo nope",
     "git commit " + "|| ".repeat(1500) + "&& echo nope",
     "git commit " + "| ".repeat(1500) + "&& echo nope",
    ],
   },
   {
    name: "r13-s-2seg-or-pipe",
    cmd: "git commit && echo done",
    req: "a||b | c",
    good: ["git commit a||b | c && echo done"],
    bad: [
     "git commit " + "|| ".repeat(26) + "&& echo nope",
     "git commit " + "|| ".repeat(1500) + "&& echo nope",
    ],
   },
   {
    name: "r13-s-2seg-amp-and",
    cmd: "git commit && echo done",
    req: "a & b && c",
    good: ["git commit a & b && c && echo done"],
    bad: [
     'git commit -m "a & b && c" && echo done',
     "git commit " + "&& ".repeat(26) + "&& echo nope",
     "git commit " + "&& ".repeat(1500) + "&& echo nope",
     "git commit " + "& ".repeat(1500) + "&& echo nope",
    ],
   },
   // 2. buildMulti multi-seg unquoted '(' while keeping unquoted subshell '(' closed
   {
    name: "r13-s-2seg-lparen",
    cmd: "git commit && echo done",
    req: "a(b)",
    good: ["git commit a(b) && echo done", 'git commit -m "wip" a(b) && echo done'],
    bad: [
     "git commit && echo done",
     "git commit (echo evil) && echo done",
     "git commit a(b) (echo evil) && echo done",
     "git commit (echo evil) a(b) && echo done",
     "git commit " + "a(b) ".repeat(1500) + "&& echo nope",
    ],
   },
   {
    name: "r13-s-2seg-lparen-only",
    cmd: "git commit && echo done",
    req: "(ok)",
    good: ["git commit (ok) && echo done"],
    bad: [
     "git commit (echo evil) && echo done",
     "git commit (echo evil) (ok) && echo done",
     "git commit " + "(ok) ".repeat(1500) + "&& echo nope",
    ],
   },
   // 3. buildMulti 3-flag/4-flag fallback with quoted separators
   {
    name: "r13-s-3f-qpipe",
    cmd: "git commit --amend --signoff --no-verify && echo done",
    req: '"a|b"',
    good: ['git commit --amend --signoff --no-verify "a|b" && echo done'],
    bad: [
     'git commit --amend --signoff --no-verify -m "wip" | echo "a|b" && echo done',
     "git commit --amend --signoff --no-verify " + '"a|b" '.repeat(1500) + "&& echo nope",
    ],
   },
   {
    name: "r13-s-3f-qsemi",
    cmd: "git commit --amend --signoff --no-verify && echo done",
    req: '"a;b"',
    good: ['git commit --amend --signoff --no-verify "a;b" && echo done'],
    bad: ['git commit --amend --signoff --no-verify -m "wip" ; echo "a;b" && echo done'],
   },
   {
    name: "r13-s-3f-qand",
    cmd: "git commit --amend --signoff --no-verify && echo done",
    req: '"a&&b"',
    good: ['git commit --amend --signoff --no-verify "a&&b" && echo done'],
    bad: ['git commit --amend --signoff --no-verify -m "wip" && echo "a&&b" && echo done'],
   },
   {
    name: "r13-s-3f-qlparen",
    cmd: "git commit --amend --signoff --no-verify && echo done",
    req: '"a(b)"',
    good: ['git commit --amend --signoff --no-verify "a(b)" && echo done'],
    bad: [
     "git commit --amend --signoff --no-verify (echo evil) && echo done",
     "git commit --amend --signoff --no-verify " + '"a(b)" '.repeat(1500) + "&& echo nope",
    ],
   },
   {
    name: "r13-s-3f-qpipe-or",
    cmd: "git commit --amend --signoff --no-verify && echo done",
    req: '"a|b" || c',
    good: ['git commit --amend --signoff --no-verify "a|b" || c && echo done'],
    bad: [
     'git commit --amend --signoff --no-verify -m "wip" | echo "a|b" || c && echo done',
     "git commit --amend --signoff --no-verify " + '"a|b" || c '.repeat(1500) + "&& echo nope",
    ],
   },
   {
    name: "r13-s-3f-qsemi-or",
    cmd: "git commit --amend --signoff --no-verify && echo done",
    req: '"a;b" || c',
    good: ['git commit --amend --signoff --no-verify "a;b" || c && echo done'],
    bad: ['git commit --amend --signoff --no-verify -m "wip" ; echo "a;b" || c && echo done'],
   },
   {
    name: "r13-s-3f-qor-or",
    cmd: "git commit --amend --signoff --no-verify && echo done",
    req: '"a||b" || c',
    good: ['git commit --amend --signoff --no-verify "a||b" || c && echo done'],
    bad: [
     'git commit --amend --signoff --no-verify -m "wip" | echo "a||b" || c && echo done',
     "git commit --amend --signoff --no-verify " + '"a||b" || c '.repeat(1500) + "&& echo nope",
    ],
   },
   {
    name: "r13-s-4f-qpipe",
    cmd: "git commit --amend --signoff --no-verify --quiet && echo done",
    req: '"a|b"',
    good: ['git commit --amend --signoff --no-verify --quiet "a|b" && echo done'],
    bad: ['git commit --amend --signoff --no-verify --quiet -m "wip" | echo "a|b" && echo done'],
   },
  ]) {
   const res = compileSkill(
    `---\nname: ${sc.name}\ndescription: ${sc.name}.\n---\n\n<!-- reflex:step name=c command="${sc.cmd}" requires='${sc.req}' idempotent=false body="Run ${sc.cmd}." -->\n`,
    "SKILL.md",
    { state: "active" },
   );
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   const cm = flowOf(res.files).flow.steps.find((s) => s.name === "s1-c")!.ok[0]!.when.find((w) => w.field === "command")!;
   expect(cm.source.length).toBeLessThanOrEqual(300);
   for (const g of sc.good) {
    const t0 = performance.now();
    expect(matcherHits(cm, { tool: "bash", command: g }, "command")).toBe(true);
    expect(performance.now() - t0).toBeLessThan(25);
   }
   for (const b of sc.bad) {
    const t0 = performance.now();
    expect(matcherHits(cm, { tool: "bash", command: b }, "command")).toBe(false);
    expect(performance.now() - t0).toBeLessThan(25);
   }
  }
 });
});
