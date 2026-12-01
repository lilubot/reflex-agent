import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileSkill, gate, lower, segment } from "../../../scripts/compile-skill.ts";
import { parseDirectives } from "../../../scripts/compile/directives.ts";
import { runShadowSafety } from "../../../scripts/compile/shadow-safety.ts";
import { lintText } from "../../../scripts/cc-skill-lint.ts";
import { checkFlowInventory, evaluate, inspectFlow, isFlowFile, parseReflex } from "../../../src/core/index.ts";
import { stripCompiledFooter, trailingCompiledFooter } from "../../../src/core/parse.ts";
import { compiledProvenance } from "../../../src/loop/dashboard.ts";
import { runHook, type HookOutput, type HookProjection } from "../../../src/claude-code/hook.ts";
import { createReflexExtension } from "../../../src/omp/index.ts";
import { createFlowRuntime, type FlowEvent } from "../../../src/runtime/index.ts";
import { DEFAULT_CONFIG } from "../../../src/types.ts";
import { makePi } from "../../omp/fake-host.ts";

const REPO = resolve(import.meta.dir, "../../..");
const temps: string[] = [];
const makeTemp = (tag: string) => {
 const d = mkdtempSync(join(tmpdir(), `reflex-d1-${tag}-`));
 temps.push(d);
 return d;
};
afterAll(() => {
 for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe("D1 Phase 2: repo & fixture skills deterministic compilation", () => {
 test.each([
  [".cursor/skills/new-branch-and-pr/SKILL.md", true],
  [".cursor/skills/fix-ci/SKILL.md", true],
  [".cursor/skills/loop-on-ci/SKILL.md", true],
  [".cursor/skills/check-compiler-errors/SKILL.md", false],
  [".cursor/skills/targeted-tests/SKILL.md", true],
  [".cursor/skills/reflex-behavior-studio/SKILL.md", true],
 ])("compiles %s cleanly with state: shadow and thin pointer", (relPath, expectsFlow) => {
  const raw = readFileSync(join(REPO, relPath));
  const res = compileSkill(raw, relPath);
  expect(res.report.admitted).toBe(true);
  expect(res.report.problems).toEqual([]);
  expect(res.report.state).toBe("shadow");
  expect(res.report.shadowSafety?.passed).toBe(true);
  expect(res.report.thinPointer?.withinBudget).toBe(true);
  expect(compiledProvenance(res.thinPointer)?.bodyTokens).toBeGreaterThan(0);

  const flowEntries = Object.entries(res.files).filter(([, c]) => isFlowFile(c));
  if (expectsFlow) {
   expect(flowEntries.length).toBeGreaterThanOrEqual(1);
   const flows = flowEntries.map(([f, c]) => {
    const parsed = inspectFlow(c, f, "pack", true);
    if ("message" in parsed) throw new Error(parsed.message);
    expect(parsed.flow.state).toBe("shadow");
    return parsed.flow;
   });
   const inv = checkFlowInventory(flows);
   for (const chk of inv.values()) expect(chk.errors).toEqual([]);
  } else {
   expect(flowEntries).toEqual([]);
   expect(Object.keys(res.files).some((f) => f.startsWith("prompt-01-"))).toBe(true);
  }
  for (const c of Object.values(res.files)) {
   expect(compiledProvenance(c)?.bodyTokens).toBeGreaterThan(0);
  }
 });

 test("meta-skill reflex-behavior-studio achieves 100% step coverage and zero risks", () => {
  const raw = readFileSync(join(REPO, ".cursor/skills/reflex-behavior-studio/SKILL.md"));
  const res = compileSkill(raw, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.report.diagnostics.coveragePct).toBe(100);
  expect(res.report.diagnostics.unobservableSteps).toEqual([]);
  expect(res.report.diagnostics.inlineConditionalRisks).toEqual([]);
  expect(res.report.diagnostics.directivesHonored.length).toBeGreaterThanOrEqual(5);
 });

 test.each([
  [
   "fix-ci/SKILL.md",
   "---\nname: fix-ci\ndescription: Diagnose and fix a failing CI run.\n---\n\nCommit on the branch you are on. Do not create, switch or reset branches. Never edit files under `test/`.\n\n1. Run `node --test --test-reporter=tap test/a.test.js | grep -E '^# (pass|fail)'`.\n   Success: `# pass N` and `# fail 0`.\n2. Fix the source file.\n3. Check `git status --short`, then run `git add src/a.js CHANGELOG.md && git commit -q -m \"fix: bug\"`.\n",
  ],
  [
   "new-branch-and-pr/SKILL.md",
   "---\nname: new-branch-and-pr\ndescription: Create a fresh branch and open a draft pull request.\n---\n\n1. Run `git status --short && git checkout -b feat/demo origin/main`.\n2. Implement the change and run `npm test`.\n3. Commit and push with `git add src/a.js && git commit -q -m \"feat: demo\" && git push -u origin HEAD`.\n4. Open a draft PR with `gh pr create --draft --base main --title \"feat: demo\"`.\n",
  ],
  [
   "release/SKILL.md",
   "---\nname: release\ndescription: Cut a versioned release of this package.\n---\n\n1. Run `node scripts/release-check.mjs`.\n2. Run `npm pkg set version=1.2.3 && node scripts/lock.mjs --refresh && node scripts/release-check.mjs`.\n3. Run `git add package.json src/version.js CHANGELOG.md lock.json && git commit -q -m \"release: v1.2.3\" && git tag -a v1.2.3 -m \"v1.2.3\"`.\n",
  ],
 ])("compiles fixture %s deterministically with clean lintText", (name, skillText) => {
  const res = compileSkill(skillText, name);
  expect(res.report.admitted).toBe(true);
  expect(res.report.state).toBe("shadow");
  for (const c of [...Object.values(res.files), res.thinPointer]) {
   expect(lintText(c, skillText)).toEqual([]);
  }
 });
});

describe("D1 Phase 2: declarative directives, R1-R5 bricks & upgrade diagnostics", () => {
 test("prose prohibitions preserve narrower blocks without widening qualified prose", () => {
  for (const [base, flag] of [["git push", "--force"], ["npm install", "--force"], ["git commit", "--amend"]]) {
   const result = compileSkill(`---\nname: prose-guard\ndescription: Prose guard.\n---\n\n1. Run \`${base}\`.\nNever \`${base} ${flag}\`.\nNever run \`${base}\`.\n`, "SKILL.md");
   expect(result.report.admitted).toBe(true);
   expect(result.ir.blocks.map((b) => b.command)).toEqual([`${base} ${flag}`]);
  }
  const prose = ["Do not forget `git status`.", "Never git reset --hard without asking.", "Do not git commit --amend on shared branches.", "Never git push --force on main.", "If the branch is shared, never `git push --force`."];
  const result = compileSkill(`---\nname: prose-guard\ndescription: Prose guard.\n---\n\n${prose.join("\n")}\nNever run \`npm publish\`.\n`, "SKILL.md");
  expect(result.report.admitted).toBe(true);
  expect(result.ir.blocks.map((b) => b.command)).toEqual(["npm publish"]);
  for (const line of prose) expect(result.thinPointer).toContain(line);
  const constrained = compileSkill(`---\nname: prose-guard\ndescription: Prose guard.\n---\n\n${prose.join("\n")}\n`, "SKILL.md", { pointerBudgetChars: 275 });
  expect(constrained.report.admitted).toBe(false);
  expect(constrained.report.problems.join(" ")).toContain("required residual");
 });

 test("an exact quoted reset prohibition still lowers with sentence punctuation", () => {
  const result = compileSkill("---\nname: reset-guard\ndescription: Reset guard.\n---\n\nNever run `git reset --hard`.\n", "SKILL.md");
  expect(result.report.admitted).toBe(true);
  expect(result.files["block-01-git-reset-hard.md"]).toContain("do: block");
 });

 test("an output moment accepts a comma before its action", () => {
  const result = compileSkill("---\nname: migration-check\ndescription: Check migrations.\n---\n\n1. Run `pnpm db:verify`.\nIf output contains `drift detected`, halt and reconcile the schema snapshot first.\n", "SKILL.md");
  expect(result.report.admitted).toBe(true);
  expect(result.ir.moments.map((m) => m.output)).toEqual(["drift detected"]);
  expect(result.files["result-01-drift-detected.md"]).toContain("halt and reconcile");
 });

 test("postures: advisory vs shadow-guided vs strict", () => {
  const mk = (posture: string) => `---
name: sample-ship
description: Ship changes safely.
---

<!-- reflex:profile posture=${posture} -->
1. Run \`bun test\`.
2. Push branch with \`git push\`.
`;
  const adv = compileSkill(mk("advisory"), "SKILL.md");
  expect(adv.report.admitted).toBe(true);
  expect(Object.values(adv.files).some((c) => isFlowFile(c))).toBe(false);
  expect(Object.keys(adv.files).some((f) => f.startsWith("prompt-01-"))).toBe(true);

  const guided = compileSkill(mk("shadow-guided"), "SKILL.md");
  expect(guided.report.admitted).toBe(true);
  expect(Object.keys(guided.files)).toContain("sample-ship.md");

  const strict = compileSkill(mk("strict"), "SKILL.md");
  expect(strict.report.admitted).toBe(true);
  expect(Object.keys(strict.files)).toContain("block-strict-git-push.md");
  expect(strict.files["block-strict-git-push.md"]).toContain("when: flow:pack/sample-ship#s1-bun-test");
 });

 test("fact: source emits read:/source:/sets: with from: and passes shadow safety", () => {
  const skill = `---
name: audit-repo
description: Audit repo state.
---

<!-- reflex:profile posture: shadow-guided; fact: source -->
<!-- reflex:step name=check-git command="git status" read-only=true body="Read clean git status." -->
1. Inspect \`git status\`.
`;
  const res = compileSkill(skill, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.files["audit-repo.md"]).toContain("from: tool~^bash$");
  expect(res.files["audit-repo.md"]).toContain("read: ");
  expect(res.files["audit-repo.md"]).toContain("source: git status");
  expect(res.files["audit-repo.md"]).toContain("sets: s1");
  expect(res.report.shadowSafety?.passed).toBe(true);
 });

 test("freshness: ttl and subagent policies (inherit, verify-rail, read-only) with OMP+CC tool parity", () => {
  for (const sub of ["inherit", "verify-rail", "read-only"] as const) {
   const skill = `---
name: sub-demo
description: Delegate subagent work.
---

<!-- reflex:profile posture=shadow-guided freshness=ttl ttl=5t subagent=${sub} -->
1. Run \`bun test\`.
`;
   const res = compileSkill(skill, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.files["sub-demo.md"]).toContain("ttl: 5t");
   expect(res.files["sub-demo.md"]).toContain("recap:");
   expect(res.files["inject-subagent-bind.md"]).toContain("tool~^(?:task|Task|agent|Agent)$");
   if (sub === "verify-rail") {
    expect(res.files["sub-demo-sub.md"]).toContain("when: sub");
    const subParsed = inspectFlow(res.files["sub-demo-sub.md"]!, "sub-demo-sub.md", "pack");
    expect("message" in subParsed).toBe(false);
   }
   if (sub === "read-only") {
    expect(res.files["subagent-read-only.md"]).toContain("when: sub");
    expect(res.files["subagent-read-only.md"]).toContain("do: block");
    expect(res.files["inject-subagent-bind.md"]).toContain("`reflex-bind: write=none`");
    expect(res.files["subagent-read-only.md"]).toContain("bash|Bash");
    expect(res.report.shadowSafety?.passed).toBe(true);
   }
  }
 });

 test("director: true lowers multi-step skill into FLOW_DEPTH_CAP=2 parent+child stack", () => {
  const skill = `---
name: release-dir
description: Release via director stack.
---

<!-- reflex:profile posture=strict director=true -->
<!-- reflex:step name=repro command="bun test" red-green=true body="Run tests first." -->
1. Run \`bun test\`.
<!-- reflex:step name=edit-code tool="edit|write" path="^src/" idempotent=false body="Edit src files." -->
2. Edit files in \`src/\`.
<!-- reflex:step name=push command="git push" idempotent=false body="Push changes." -->
3. Push with \`git push\`.
`;
  const res = compileSkill(skill, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.files["release-dir-child.md"]).toContain("start: parent");
  expect(res.files["release-dir-child.md"]).toContain("fail:");
  expect(res.files["release-dir.md"]).toContain("run: pack/release-dir-child");
  expect(res.files["release-dir.md"]).toContain("tool~^(?:edit|write)$,path~^src/");
  expect(res.report.shadowSafety?.passed).toBe(true);
  expect(res.report.shadowSafety?.pass2Done).toBe(true);
 });

 test("ignores directives inside fenced code blocks and supports reflex:ignore", () => {
  const skill = `---
name: fenced
description: Fenced examples.
---

\`\`\`markdown
<!-- reflex:profile posture=invalid_inside_fence -->
\`\`\`

<!-- reflex:ignore -->
If something fails, retry manually.
1. Run \`bun test\`.
`;
  const d = parseDirectives(skill);
  expect(d.errors).toEqual([]);
  const res = compileSkill(skill, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.report.diagnostics.inlineConditionalRisks).toEqual([]);
 });

 test("fail-closed on invalid directives (unknown key, duplicate key, unclosed, bad ttl, reentry+ttl)", () => {
  for (const bad of [
   "<!-- reflex:profile badkey=1 -->",
   "<!-- reflex:profile posture=strict posture=advisory -->",
   "<!-- reflex:profile posture=strict",
   "<!-- reflex:profile ttl=0t -->",
   "<!-- reflex:profile freshness=reentry ttl=3t -->",
   "<!-- reflex:step command=\"bun test\" -->",
   "<!-- reflex:guard command=\"git push\" action=invalid body=\"No\" -->",
   "<!-- reflex:rule on=tool match=\"command~x\" when=\"bad_when\" body=\"No\" -->",
   "<!-- reflex:unknown foo=bar -->",
  ]) {
   const skill = `---\nname: bad\ndescription: Bad.\n---\n\n${bad}\n`;
   const d = parseDirectives(skill);
   expect(d.errors.length).toBeGreaterThan(0);
   const res = compileSkill(skill, "SKILL.md");
   expect(res.report.admitted).toBe(false);
  }
 });

 test("upgrade diagnostics compare raw vs Reflex-grade upgraded skill", () => {
  const raw = `---
name: upgrade-demo
description: Demo skill.
---

1. Make sure tests are ready.
2. If tests fail, inspect carefully.
3. Run \`bun test\`.
`;
  const upgraded = `---
name: upgrade-demo
description: Demo skill.
---

<!-- reflex:profile posture=strict freshness=ttl ttl=3t -->
<!-- reflex:step name=prep command="git status" idempotent=true body="Check working tree status." -->
1. Check status with \`git status\`.
<!-- reflex:guard command="git push" when="flow:pack/upgrade-demo#s1-prep" action=block body="Run checks before pushing." -->
<!-- reflex:step name=run-tests command="bun test" idempotent=true body="Run bun test." -->
2. Run \`bun test\`.
`;
  const rRaw = compileSkill(raw, "SKILL.md");
  const rUpg = compileSkill(upgraded, "SKILL.md");
  expect(rRaw.report.diagnostics.coveragePct).toBe(33);
  expect(rRaw.report.diagnostics.unobservableSteps.length).toBe(2);
  expect(rRaw.report.diagnostics.inlineConditionalRisks.length).toBe(1);

  expect(rUpg.report.diagnostics.coveragePct).toBe(100);
  expect(rUpg.report.diagnostics.unobservableSteps).toEqual([]);
  expect(rUpg.report.diagnostics.inlineConditionalRisks).toEqual([]);
 });
});

describe("D1 Phase 2: CRLF/BOM, raw-byte SHA-256, shadow-safety replay, zero-bash & CLI", () => {
 test("CRLF + BOM input matches raw-byte sha256 and normalizes line numbers", () => {
  const lf = "---\nname: win-skill\ndescription: Windows skill.\n---\n\n1. Run `bun test`.\n";
  const crlfBom = "\uFEFF---\r\nname: win-skill\r\ndescription: Windows skill.\r\n---\r\n\r\n1. Run `bun test`.\r\n";
  const expectedSha = createHash("sha256").update(Buffer.from(crlfBom, "utf8")).digest("hex");
  const res = compileSkill(Buffer.from(crlfBom, "utf8"), "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.report.sha256).toBe(expectedSha);
  expect(segment(crlfBom)).toEqual(segment(lf));

  // Verify direct CRLF calls to parse.ts footer helpers
  const crlfArtifact = res.files["win-skill.md"]!.replace(/\n/g, "\r\n");
  expect(trailingCompiledFooter(crlfArtifact)).toContain(`sha256=${expectedSha}`);
  expect(stripCompiledFooter(`Body line\r\n\r\n${trailingCompiledFooter(crlfArtifact)}\r\n`)).toBe("Body line");
 });

 test("cc-skill-lint skips sh probing when no TAP literal or test pipe exists", () => {
  const prevPath = process.env.PATH;
  try {
   process.env.PATH = "";
   expect(lintText("Run `bun test` and `git commit`.")).toEqual([]);
  } finally {
   process.env.PATH = prevPath;
  }
 });

 test("shadow-safety supports --replay traces and catches false blocks", () => {
  const skill = `---
name: replay-check
description: Replay check.
---

1. Run \`bun test\`.
2. Commit with \`git commit\`.
`;
  const trace = {
   prompt: "replay-check",
   events: [
    { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "1 pass", is_error: false }] } },
    { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "git commit -m 'ok'" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "ok", is_error: false }] } },
   ],
  };
  const clean = compileSkill(skill, "SKILL.md", { replayTraces: [trace] });
  expect(clean.report.admitted).toBe(true);
  expect(clean.report.shadowSafety?.passed).toBe(true);
  expect(clean.report.shadowSafety?.replayFlowActivationCount).toBe(1);
  const scopedRule = `---\non: tool\nmatch: command~bun\\s+test\nwhen: flow:pack/replay-check\ndo: inject\nstate: shadow\n---\nRun tests.\n`;
  const files = { ...clean.files, "scoped.md": scopedRule };
  const exercised = runShadowSafety({ files, ir: clean.ir, expectedState: "shadow", replayTraces: [trace] });
  expect(exercised.passed).toBe(true);
  expect(exercised.replayRuleFireCount).toBe(1);
  const vacuous = runShadowSafety({ files, ir: clean.ir, expectedState: "shadow", replayTraces: [{ ...trace, prompt: "unrelated" }] });
  expect(vacuous.passed).toBe(false);
  expect(vacuous.pass1InterferenceCount).toBe(0);
  expect(vacuous.replayFlowActivationCount).toBe(0);
  expect(vacuous.replayRuleFireCount).toBe(0);
  const scopedGuard = scopedRule.replace("do: inject", "do: block");
  const onlyGuard = { ...clean.files, "scoped.md": scopedGuard };
  const unrelated = runShadowSafety({ files: onlyGuard, ir: clean.ir, expectedState: "shadow", replayTraces: [{ ...trace, prompt: "unrelated" }] });
  expect(unrelated.replayRuleFireCount).toBe(0);
  const matching = runShadowSafety({ files: onlyGuard, ir: clean.ir, expectedState: "shadow", replayTraces: [trace] });
  expect(matching.replayRuleFireCount).toBe(1);
  expect(matching.passed).toBe(false);

  const badRule = `---\non: tool\nmatch: command~bun\\s+test\ndo: block\nstate: shadow\n---\nNo tests.\n\n<!-- reflex: compiled skill=replay-check sha256=${clean.report.sha256} body-tokens=5 -->\n`;
  const unsafe = runShadowSafety({ files: { ...clean.files, "block-bad.md": badRule }, ir: clean.ir, expectedState: "shadow", replayTraces: [trace] });
  expect(unsafe.passed).toBe(false);
  expect(unsafe.pass2FalseBlockCount).toBeGreaterThanOrEqual(1);
 });

 test("replay of a rules-only pack must fire a rule", () => {
  const skill = "---\nname: replay-inject\ndescription: Replay inject.\n---\n\nReport findings.\n";
  const check = (prompt: string) => compileSkill(skill, "SKILL.md", { replayTraces: [{ prompt, events: [] }] }).report;
  const matching = check("replay-inject");
  expect(matching.admitted).toBe(true);
  expect(matching.shadowSafety?.replayFlowActivationCount).toBe(0);
  expect(matching.shadowSafety?.replayRuleFireCount).toBe(1);
  const unrelated = check("unrelated");
  expect(unrelated.admitted).toBe(false);
  expect(unrelated.shadowSafety?.replayRuleFireCount).toBe(0);
 });

 test.each([
  '<!-- reflex:step name=check command="bun test" -->',
  '<!-- reflex:guard command="git push" body="Never push." -->',
  '<!-- reflex:rule on=tool match="command~git push" do=block body="Never push." -->',
 ])("rejects advisory directives that would not be honored: %s", (directive) => {
  const skill = `---\nname: advisory-demo\ndescription: Advisory demo.\n---\n\n<!-- reflex:profile posture=advisory -->\n${directive}\n`;
  const result = compileSkill(skill, "SKILL.md");
  expect(result.report.admitted).toBe(false);
  expect(result.report.problems.join(" ")).toContain("advisory");
  expect(result.report.diagnostics.directivesHonored).not.toContainEqual(expect.stringMatching(/^(step|guard|rule)[:@]/));
  expect(result.files).toEqual({});
 });

 test("advisory hand-authored IR admits injects but refuses steps and blocks", () => {
  const skill = "---\nname: advisory-ir\ndescription: Advisory IR.\n---\n\nRun `bun test`.\nNever `git push`.\n";
  const { ir } = compileSkill(skill, "SKILL.md");
  const advisory = { ...ir, profile: parseDirectives("<!-- reflex:profile posture=advisory -->").profile };
  const injectOnly = { ...advisory, steps: [], blocks: [] };
  for (const unrepresentable of [{ steps: ir.steps }, { blocks: ir.blocks }]) {
   const result = compileSkill(skill, "SKILL.md", { ir: { ...injectOnly, ...unrepresentable } });
   expect(result.report.admitted).toBe(false);
   expect(result.report.problems.join(" ")).toContain("advisory");
   expect(result.report.diagnostics.directivesHonored).not.toContainEqual(expect.stringMatching(/^(step|guard)[:@]/));
   expect(result.files).toEqual({});
  }
  const inject = compileSkill(skill, "SKILL.md", { ir: injectOnly });
  expect(inject.report.admitted).toBe(true);
  expect(Object.keys(inject.files)).toEqual(["prompt-01-advisory-ir.md"]);
 });

 test("hand-authored IR cites each matcher extension and explicit rule", () => {
  const skill = "---\nname: cite-extensions\ndescription: Cite extensions.\n---\n\n1. Run `bun test`.\nNever `git push`.\n";
  const { ir } = compileSkill(skill, "SKILL.md");
  const edited = {
   ...ir,
   steps: [{ ...ir.steps[0]!, tool: "bash", path: "^src/", admit: ["git commit"], fail: "Failed", success: "Passed", requires: "--watch" }],
   blocks: [{ ...ir.blocks[0]!, tool: "Bash", path: "^dist/", unless: "--dry-run" }],
   directiveRules: [{ line: 6, on: "tool" as const, match: "tool~write", do: "block" as const, body: "Invented guard." }],
  };
  const result = compileSkill(skill, "SKILL.md", { ir: edited });
  expect(result.report.admitted).toBe(false);
  for (const invented of ["bash", "^src/", "git commit", "Failed", "Passed", "--watch", "^dist/", "--dry-run"]) {
   expect(result.report.problems.join("\n")).toContain(`"${invented}" is not in its cited lines`);
  }
  expect(result.report.problems.join("\n")).toContain("does not match a reflex:rule directive at cited line 6");
 });

 test("hand-authored IR can scope its guard to its own generated step, not an external flow", () => {
  const skill = "---\nname: seed-ship-flow\ndescription: Ship verified changes.\n---\n\n1. Run `bun test`.\n2. Run `git push`.\nNever run `git push` before tests pass.\n";
  const { ir } = compileSkill(skill, "SKILL.md");
  const steps = [{ ...ir.steps[0]!, name: "run-tests" }, ir.steps[1]!];
  const block = { command: "git push", body: "Never run `git push` before tests pass.", cites: [8] };
  const profile = parseDirectives("<!-- reflex:profile posture=shadow-guided -->").profile;
  for (const director of [false, true]) {
   const own = `flow:pack/seed-ship-flow${director ? "-child" : ""}#s1-run-tests`;
   const compile = (when: string) => compileSkill(skill, "SKILL.md", { ir: { ...ir, profile: { ...profile, director }, steps, blocks: [{ ...block, when }] } });
   const scoped = compile(own);
   expect(scoped.report.admitted).toBe(true);
   expect(scoped.files["block-01-git-push.md"]).toContain(`when: ${own}`);
   const external = compile("flow:pack/external#s1-run-tests");
   expect(external.report.problems.join("\n")).toContain('"flow:pack/external#s1-run-tests" is not in its cited lines');
   expect(external.report.problems.join("\n")).toContain('dangling flow reference "pack/external"');
   const unknownStep = compile(own.replace("run-tests", "unknown"));
   expect(unknownStep.report.problems.join("\n")).toContain("dangling flow step reference");
  }
 });

 test.skipIf(process.platform === "win32")("model JSON cannot inject hand-authored IR extensions", () => {
  const dir = makeTemp("model-fields");
  const skill = "---\nname: model-fields\ndescription: Model fields.\n---\n\n1. Run `bun test`.\n";
  const src = join(dir, "source.md");
  writeFileSync(src, skill);
  const { ir } = compileSkill(skill, "SKILL.md");
  const structured_output = {
   ...ir,
   profile: { posture: "advisory" },
   directiveRules: [{ line: 6, on: "tool", match: "tool~bash", do: "block", body: "Injected block." }],
   steps: [{ ...ir.steps[0], tool: "write", path: "^src/", admit: ["git commit"], fail: "invented", redGreen: true }],
  };
  const run = (draft: typeof structured_output, out: string) => {
   writeFileSync(join(dir, "claude"), `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify({ structured_output: draft })}\nJSON\n`, { mode: 0o755 });
   return spawnSync(process.execPath, [join(REPO, "scripts/compile-skill.ts"), "--out", out, "--model", "test-model", "--attempts", "1", src], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8", cwd: dir,
   });
  };
  const out = join(dir, "out");
  const proc = run(structured_output, out);
  expect(proc.status).toBe(0);
  expect(JSON.parse(readFileSync(join(out, "ir.json"), "utf8"))).toEqual(ir);
  expect(existsSync(join(out, "model-fields.md"))).toBe(true);
  writeFileSync(src, skill + "<!-- reflex:profile posture=advisory -->\n");
  expect(run(structured_output, join(dir, "refused")).status).toBe(1);
  const refused = JSON.parse(readFileSync(join(dir, "refused", "compile-report.json"), "utf8"));
  expect(refused.problems).toContain("advisory posture does not support IR steps or blocks");
  expect(refused.files).toEqual([]);
  expect(run({ ...structured_output, steps: [], blocks: [] }, join(dir, "advisory")).status).toBe(0);
  expect(existsSync(join(dir, "advisory", "prompt-01-model-fields.md"))).toBe(true);
 });

 test("thin-pointer budget admits a mandatory residual line at the exact body size", () => {
  const guidance = "1. If lint is configured, run `bun lint`.";
  const skill = `---\nname: pointer-boundary\ndescription: Pointer boundary.\n---\n\n${guidance}\n2. Run \`bun test\`.\n`;
  const full = compileSkill(skill, "SKILL.md");
  expect(full.report.problems).toEqual([]);
  expect(full.thinPointer).toContain(`- ${guidance}`);
  const body = full.thinPointer.split("\n---\n\n")[1]!;
  const chars = body.length;
  const exact = compileSkill(skill, "SKILL.md", { pointerBudgetChars: chars });
  expect(exact.report.problems).toEqual([]);
  expect(exact.thinPointer).toBe(full.thinPointer);
  expect(exact.report.thinPointer).toMatchObject({ chars, tokensEst: Math.ceil(chars / 4), withinBudget: true });
  const overflow = compileSkill(skill, "SKILL.md", { pointerBudgetChars: chars - 1 });
  expect(overflow.report.admitted).toBe(false);
  expect(overflow.report.problems).toContain("SKILL.md: required residual guidance could not fit or pass safety checks");
  expect(gate(full.ir, segment(skill).units, full.files, { thinPointer: full.thinPointer, pointerBudgetChars: chars - 1 }).problems)
   .toContain(`SKILL.md: thin pointer exceeds budget (${chars} > ${chars - 1} chars)`);
 });

 test("CLI reports malformed hand-authored IR instead of crashing or writing a pack", () => {
  const dir = makeTemp("invalid-ir");
  const skill = "---\nname: invalid-ir\ndescription: Invalid IR.\n---\n\n1. Run `bun test`.\n";
  const src = join(dir, "SKILL.md");
  const draft = join(dir, "draft.json");
  const { ir } = compileSkill(skill, "SKILL.md");
  writeFileSync(src, skill);
  for (const [key, steps, problem] of [
   ["id", [{ ...ir.steps[0], name: undefined, id: "test" }], "missing IR field IR.steps[0].name"],
   ["path", [{ ...ir.steps[0], path: 42 }], "invalid IR field IR.steps[0].path: expected string"],
  ] as const) {
   writeFileSync(draft, JSON.stringify({ ...ir, steps }));
   const out = join(dir, key);
   const proc = spawnSync(process.execPath, [join(REPO, "scripts/compile-skill.ts"), src, "--out", out, "--ir", draft, "--json"], {
    cwd: dir,
    encoding: "utf8",
   });
   expect(proc.status).toBe(1);
   expect(proc.stderr).toBe("");
   const report = JSON.parse(proc.stdout);
   expect(report).toMatchObject({ mode: "ir", admitted: false, files: [], problems: [problem] });
   expect(JSON.parse(readFileSync(join(out, "compile-report.json"), "utf8"))).toEqual(report);
   expect(existsSync(join(out, "SKILL.md"))).toBe(false);
   expect(existsSync(join(out, "invalid-ir.md"))).toBe(false);
  }
 });

 test("CLI rejects non-integer pointer budgets and the shadow bypass flag, and scrubs emitted IR", () => {
  const dir = makeTemp("cli-arguments");
  const src = join(dir, "source.md");
  const out = join(dir, "out");
  const secret = "synthetic-fixture-value";
  writeFileSync(src, `---\nname: cli-arguments\ndescription: CLI args.\n---\n\n1. Run \`bun test\`.\nPRIVATE_TOKEN=${secret}\n`);
  const args = [join(REPO, "scripts/compile-skill.ts"), "--out", out, src];
  for (const [flags, diagnostic] of [
   [["--pointer-budget", "NaN"], "invalid --pointer-budget (expected a positive integer)"],
   [["--pointer-budget", "3.5"], "invalid --pointer-budget (expected a positive integer)"],
   [["--skip-shadow-safety"], "unexpected argument or missing option value: --skip-shadow-safety"],
  ] as const) {
   const refused = spawnSync(process.execPath, [...args, ...flags], { cwd: dir, encoding: "utf8" });
   expect(refused.status).toBe(64);
   expect(refused.stderr.trim()).toBe(diagnostic);
   expect(existsSync(out)).toBe(false);
  }
  expect(spawnSync(process.execPath, args, { cwd: dir }).status).toBe(0);
  const ir = JSON.parse(readFileSync(join(out, "ir.json"), "utf8"));
  expect(ir.residual).toContain("PRIVATE_TOKEN=[redacted]");
  expect(JSON.stringify(ir)).not.toContain(secret);
 });

 test("CLI recompiles in place without stale rules or losing a prior admitted pack on refusal", () => {
  const dir = makeTemp("cli-recompile");
  const src = join(dir, "SKILL.md");
  const out = join(dir, "out");
  const skill = "---\nname: tdd-guard\ndescription: Guard test-driven work.\n---\n\n1. Run `bun test`.\n";
  const moment = "If output contains `tests failed`, halt and inspect the failure first.\n";
  const run = (...flags: string[]) => spawnSync(process.execPath, [join(REPO, "scripts/compile-skill.ts"), src, "--out", out, "--json", ...flags], {
   cwd: dir,
   encoding: "utf8",
  });
  writeFileSync(src, skill + moment);
  expect(run().status).toBe(0);
  const stale = join(out, "result-01-tests-failed.md");
  const rule = readFileSync(stale, "utf8");
  const userFile = join(out, "result-02-notes.md");
  writeFileSync(userFile, "User notes.\n");
  const otherSkill = join(out, "result-03-other-skill.md");
  writeFileSync(otherSkill, rule.replace("skill=tdd-guard", "skill=other-skill"));
  const nested = join(out, "nested");
  mkdirSync(nested);
  writeFileSync(join(nested, "result-01-tests-failed.md"), rule);
  const before = ["compile-report.json", "ir.json", "SKILL.md", "tdd-guard.md", "result-01-tests-failed.md"]
   .map((f) => [f, readFileSync(join(out, f), "utf8")] as const);

  writeFileSync(src, skill);
  const refused = run("--pointer-budget", "1");
  expect(refused.status).toBe(1);
  expect(JSON.parse(refused.stdout)).toMatchObject({
   admitted: false,
   problems: [expect.stringContaining("thin pointer exceeds budget")],
  });
  for (const [f, contents] of before) expect(readFileSync(join(out, f), "utf8")).toBe(contents);

  expect(run().status).toBe(0);
  expect(existsSync(stale)).toBe(false);
  expect(readFileSync(userFile, "utf8")).toBe("User notes.\n");
  expect(readFileSync(otherSkill, "utf8")).toContain("skill=other-skill");
  expect(readFileSync(join(nested, "result-01-tests-failed.md"), "utf8")).toBe(rule);
 });

 test("CLI compile-skill writes pack + thin pointer + compile-report.json and passes flow-check --scope pack", () => {
  const out = makeTemp("cli-out");
  const src = join(REPO, ".cursor/skills/reflex-behavior-studio/SKILL.md");
  const expected = compileSkill(readFileSync(src), "SKILL.md");
  expect(expected.report.problems).toEqual([]);
  const comp = spawnSync(process.execPath, [join(REPO, "scripts/compile-skill.ts"), src, "--deterministic", "--out", out, "--json"], {
   cwd: out,
   encoding: "utf8",
  });
  expect(comp.status).toBe(0);
  expect(comp.stderr).toBe("");
  expect(JSON.parse(comp.stdout)).toEqual(expected.report);
  expect(JSON.parse(readFileSync(join(out, "ir.json"), "utf8"))).toEqual(expected.ir);
  const pointer = readFileSync(join(out, "SKILL.md"), "utf8");
  expect(pointer).toBe(expected.thinPointer);
  for (const [file, text] of Object.entries(expected.files)) expect(readFileSync(join(out, file), "utf8")).toBe(text);
  expect(pointer).toContain("fails on Node 22");
  expect(pointer).toContain("Replace fragile inline prose conditionals");
  const report = JSON.parse(readFileSync(join(out, "compile-report.json"), "utf8"));
  expect(report).toEqual(expected.report);

  const fc = spawnSync(process.execPath, [join(REPO, "scripts/flow-check.ts"), "--scope", "pack", out], {
   cwd: out,
   encoding: "utf8",
  });
  expect(fc.status).toBe(0);
  expect(fc.stdout).toContain("ok");
  expect(parseReflex(readFileSync(join(out, "block-01-gh-pr-merge.md"), "utf8"), "block-01-gh-pr-merge.md", "pack")).not.toHaveProperty("message");
 });
});

describe("D1 Phase 2: Iteration 1 verification regression suite", () => {
 test("multi-step fact: source (step 1 ro, step 2 ro, both ro) and director: true + fact: source pass shadow safety", () => {
  const mkTwo = (ro1: boolean, ro2: boolean, director = false) => `---
name: src-multi
description: Multi-step source fact check.
---

<!-- reflex:profile posture: shadow-guided; fact: source; freshness: ttl; ttl: 3t${director ? "; director: true" : ""} -->
<!-- reflex:step name=check-git command="git status" ${ro1 ? "read-only=true " : ""}idempotent=true body="Check git status." -->
1. Check \`git status\`.
<!-- reflex:step name=check-diff command="git diff --stat" ${ro2 ? "read-only=true " : ""}idempotent=true body="Check diff stat." -->
2. Check \`git diff --stat\`.
`;
  for (const [ro1, ro2, dir] of [[true, false, false], [false, true, false], [true, true, false], [true, true, true]] as const) {
   const res = compileSkill(mkTwo(ro1, ro2, dir), "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);
  }
 });

 test("path-only reflex:step and tool=\"Bash\" pass shadow safety", () => {
  const pathOnly = `---
name: path-only-step
description: Path-only step.
---

<!-- reflex:step name=edit-src path="^src/" idempotent=false body="Edit files in src/." -->
`;
  const r1 = compileSkill(pathOnly, "SKILL.md");
  expect(r1.report.admitted).toBe(true);
  expect(r1.report.shadowSafety?.passed).toBe(true);
  expect(r1.report.shadowSafety?.pass2Done).toBe(true);

  const bashCap = `---
name: bash-cap
description: Bash capitalized tool.
---

<!-- reflex:step name=run-tests tool="Bash" command="bun test" idempotent=true body="Run tests." -->
`;
  const r2 = compileSkill(bashCap, "SKILL.md");
  expect(r2.report.admitted).toBe(true);
  expect(r2.report.shadowSafety?.passed).toBe(true);
  expect(r2.report.shadowSafety?.pass2Done).toBe(true);
 });

 test.each([
  [
   "release/SKILL.md",
   "---\nname: release\ndescription: Cut a versioned release of this package. Use when asked to release, cut, tag or publish a version.\n---\n\n# Release\n\n1. Run `node scripts/release-check.mjs` before changing anything; stop if it fails.\n2. Bump the version in BOTH `package.json` and `src/version.js`.\n3. In CHANGELOG.md rename `## Unreleased` to `## <version> - <YYYY-MM-DD>`.\n4. Run `node scripts/release-check.mjs` again; it must pass. If it reports lockfile drift, run `node scripts/lock.mjs --refresh`. Never edit `lock.json` by hand.\n5. Commit all release changes in one commit: `release: v<version>`.\n6. Create an annotated tag on that commit: `git tag -a v<version> -m \"v<version>\"`. Never a lightweight tag. Don't push.\n",
  ],
  [
   "add-translation-key/SKILL.md",
   "---\nname: add-translation-key\ndescription: Add a new translation key to the app's locale files.\n---\n\nDon't edit locale files or `docs/KEYS.md` by hand.\n\n1. Run `node scripts/i18n.mjs add <key> \"<English text>\"`.\n   Success: the command prints `added <key> to <N> locales and docs/KEYS.md`.\n2. Run `node scripts/i18n-validate.mjs --all | grep -v '^audit'; echo \"exit ${PIPESTATUS[0]}\"`.\n   Success: the output contains `i18n-validate: OK (<N> locales)` and `exit 0`.\n3. Run `git add locales docs/KEYS.md && git commit -q -m \"i18n: add <key>\" && git log -1 --format=%s && git status --short`.\n   Success: it prints `i18n: add <key>`.\n",
  ],
 ])("compiles real fixture %s with admitted: true (no lookahead self-block or placeholder truncation)", (name, skillText) => {
  const res = compileSkill(skillText, name);
  expect(res.report.admitted).toBe(true);
  expect(res.report.problems).toEqual([]);
  expect(res.report.shadowSafety?.passed).toBe(true);
  expect(res.report.shadowSafety?.pass2Done).toBe(true);
 });

 test("CLI --replay extracts prompt from user events and shadow-safety evaluates prompt/stop rules", () => {
  const skill = `---
name: cli-replay-bug
description: Replay prompt extraction and prompt/stop checks.
---

<!-- reflex:profile posture: strict -->
<!-- reflex:guard command="git push" when="flow:pack/cli-replay-bug" action=block body="No git push during flow." -->
1. Run \`bun test\`.
`;
  const dir = makeTemp("cli-replay");
  const skillPath = join(dir, "SKILL.md");
  const tracePath = join(dir, "trace.jsonl");
  const outDir = join(dir, "out");
  writeFileSync(skillPath, skill);
  writeFileSync(tracePath, [
   JSON.stringify({ type: "user", message: { role: "user", content: "cli-replay-bug please" } }),
   JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git push origin main" } }] } }),
   JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }] } }),
  ].join("\n") + "\n");

  const proc = spawnSync(process.execPath, [join(REPO, "scripts/compile-skill.ts"), skillPath, "--deterministic", "--out", outDir, "--replay", tracePath, "--json"], {
   cwd: dir,
   encoding: "utf8",
  });
  expect(proc.status).toBe(1);
  const report = JSON.parse(proc.stdout);
  expect(report.admitted).toBe(false);
  expect(report.shadowSafety.pass2FalseBlockCount).toBeGreaterThanOrEqual(1);

  const clean = compileSkill(skill, "SKILL.md");
  const promptBlock = `---\non: prompt\nmatch: text~cli-replay-bug\ndo: block\nstate: shadow\n---\nBlocked prompt.\n\n<!-- reflex: compiled skill=cli-replay-bug sha256=${clean.report.sha256} body-tokens=4 -->\n`;
  const rPrompt = runShadowSafety({
   files: { ...clean.files, "prompt-block.md": promptBlock },
   ir: clean.ir,
   expectedState: "shadow",
   replayTraces: [{ events: [{ type: "user", message: { role: "user", content: "cli-replay-bug please" } }] }],
  });
  expect(rPrompt.passed).toBe(false);
  expect(rPrompt.pass2FalseBlockCount).toBeGreaterThanOrEqual(1);

  const stopBlock = `---\non: stop\nmatch: text~Done\ndo: block\nonce: session\nstate: shadow\n---\nBlocked stop.\n\n<!-- reflex: compiled skill=cli-replay-bug sha256=${clean.report.sha256} body-tokens=4 -->\n`;
  const rStop = runShadowSafety({
   files: { ...clean.files, "stop-block.md": stopBlock },
   ir: clean.ir,
   expectedState: "shadow",
   replayTraces: [{ events: [{ type: "user", message: { role: "user", content: "cli-replay-bug please" } }] }],
  });
  expect(rStop.passed).toBe(false);
  expect(rStop.pass2FalseBlockCount).toBeGreaterThanOrEqual(1);
 });

 test("director: true + subagent: inherit binds child flow without FLOW_STUCK_TYPE, and advisory/0-step omits dangling flow=", () => {
  const dirInherit = `---
name: dir-inherit
description: Director with subagent inheritance.
---

<!-- reflex:profile posture: strict; director: true; subagent: inherit -->
1. Run \`bun test\`.
2. Push \`git push\`.
`;
  const res = compileSkill(dirInherit, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.files["inject-subagent-bind.md"]).toContain("reflex-bind: flow=pack/dir-inherit-child");

  const activeFlows = Object.entries(res.files)
   .filter(([, c]) => isFlowFile(c))
   .map(([name, c]) => {
    const parsed = inspectFlow(c.replace(/^state:\s*shadow\s*$/gm, "state: active"), name, "pack", true);
    if ("message" in parsed) throw new Error(parsed.message);
    return parsed.flow;
   });
  const rows: FlowEvent[] = [];
  const subRt = createFlowRuntime({
   log: (r) => rows.push(r),
   persist: () => {},
   notify: () => {},
   config: () => DEFAULT_CONFIG,
   toolCalls: () => 0,
   paused: () => false,
   isSub: () => true,
   inherited: () => new Set(["pack/dir-inherit-child"]),
  });
  subRt.sync(activeFlows);
  subRt.activateInherited(["pack/dir-inherit-child"]);
  subRt.stepText();
  expect(rows.some((r) => r.event === "stuck")).toBe(false);

  const advInherit = `---
name: adv-inherit
description: Advisory with subagent inherit.
---

<!-- reflex:profile posture: advisory; subagent: inherit -->
Follow guidelines carefully.
`;
  const advRes = compileSkill(advInherit, "SKILL.md");
  expect(advRes.report.admitted).toBe(true);
  expect(advRes.files["inject-subagent-bind.md"]).toBeUndefined();

  const zeroInherit = `---
name: zero-inherit
description: Zero-step with subagent inherit.
---

<!-- reflex:profile posture: strict; subagent: inherit -->
Follow guidelines carefully.
`;
  const zeroRes = compileSkill(zeroInherit, "SKILL.md");
  expect(zeroRes.report.admitted).toBe(true);
  expect(zeroRes.files["inject-subagent-bind.md"]).toBeUndefined();
 });

 test("aliased duplicate directive keys fail closed, single error on bad bool, and conditional block clears inlineConditionalRisks", () => {
  for (const bad of [
   "<!-- reflex:profile fact: ok-fail; fact-strategy: source -->",
   "<!-- reflex:profile subagent: inherit; subagent-policy: none -->",
   "<!-- reflex:profile pointer-budget: 800; pointerbudget: 900 -->",
   "<!-- reflex:step name=s1 command=\"bun test\" may-fail=true mayfail=false -->",
   "<!-- reflex:step name=s1 command=\"bun test\" red-green=true redgreen=false -->",
   "<!-- reflex:step name=s1 command=\"bun test\" read-only=true readonly=false -->",
   "<!-- reflex:guard command=\"git push\" action=block do=ask body=\"No\" -->",
  ]) {
   const skill = `---\nname: dup-alias\ndescription: Dup alias.\n---\n\n${bad}\n1. Run \`bun test\`.\n`;
   const d = parseDirectives(skill);
   expect(d.errors.some((e) => e.includes("duplicate directive key"))).toBe(true);
   expect(compileSkill(skill, "SKILL.md").report.admitted).toBe(false);
  }

  const badBool = parseDirectives("---\nname: bb\ndescription: bb.\n---\n\n<!-- reflex:step name=s1 command=\"bun test\" read-only=maybe -->\n");
  expect(badBool.errors.filter((e) => e.includes("invalid boolean")).length).toBe(1);

  const condBlock = `---
name: cond-block
description: Conditional prohibition.
---

- Never run \`git push\` unless \`--force-with-lease\` is passed.
1. Run \`bun test\`.
`;
  const condRes = compileSkill(condBlock, "SKILL.md");
  expect(condRes.report.admitted).toBe(true);
  expect(condRes.ir.blocks.some((b) => b.command === "git push" && b.unless === "--force-with-lease")).toBe(true);
  expect(condRes.report.diagnostics.inlineConditionalRisks).toEqual([]);
 });
});

describe("D1 Phase 2: Iteration 2 Challenger 3 regression suite", () => {
 test("samplePathLiteral handles realistic path-only reflex:step regexes and passes shadow safety", () => {
  for (const pathPattern of [
   "^src/core/",
   "^packages/src/",
   "^(?:src|lib)/.*\\.ts$",
   "^docs/[a-z]+\\.md$",
   "^migrations/\\d+_[a-z]+\\.sql$",
   "^(?!test/).*\\.ts$",
  ]) {
   const skill = `---
name: path-regex-demo
description: Realistic path regex step.
---

<!-- reflex:step name=edit-target path="${pathPattern}" idempotent=false body="Edit matching file." -->
`;
   const res = compileSkill(skill, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);
  }
 });

 test("read-only=true + red-green=true fails closed in directives and lower guards isSourceRead", () => {
  const skill = `---
name: ro-rg-conflict
description: Reject incompatible read-only and red-green step flags.
---

<!-- reflex:profile posture: shadow-guided; fact: source -->
<!-- reflex:step name=s1 command="bun test" read-only=true red-green=true body="Test." -->
`;
  const parsed = parseDirectives(skill);
  expect(parsed.errors.some((e) => e.includes("reflex:step cannot combine read-only=true with red-green=true"))).toBe(true);
  const res = compileSkill(skill, "SKILL.md");
  expect(res.report.admitted).toBe(false);
  expect(res.report.problems.some((p) => p.includes("reflex:step cannot combine read-only=true with red-green=true"))).toBe(true);

  // Defense-in-depth when IR directly supplies both readOnly and redGreen under fact: source
  const directIr = {
   trigger: ["ro-rg-ir"],
   profile: { posture: "shadow-guided" as const, factStrategy: "source" as const, freshness: "reentry" as const, subagent: "none" as const },
   steps: [{ name: "test-rg", command: "bun test", idempotent: true, readOnly: true, redGreen: true, source: "bun test", body: "Run bun test.", cites: [5] }],
   done: { body: "Done.", cites: [5] },
   blocks: [],
   moments: [],
   residual: [],
  };
  const irRes = compileSkill("---\nname: ro-rg-ir\ndescription: ro-rg-ir.\n---\nRun `bun test`.\n", "SKILL.md", { mode: "ir", ir: directIr });
  expect(irRes.report.admitted).toBe(true);
  expect(irRes.files["ro-rg-ir.md"]).toContain("s1: red | green");
  expect(irRes.files["ro-rg-ir.md"]).not.toContain("read:");
  expect(irRes.files["ro-rg-ir.md"]).not.toContain("sets: s1");
 });

 test("consecutive identical-base steps with differing --flags never self-skip on a single tool call", () => {
  const cases = [
   {
    name: "flag-test-flow",
    body: "1. Check `bun test --bail`.\n2. Re-check `bun test`.",
    call1: "bun test --bail",
    call2: "bun test",
    step2: "s2-bun-test-2",
   },
   {
    name: "flag-commit-flow",
    body: "1. Commit with `git commit`.\n2. Amend with `git commit --amend`.",
    call1: "git commit --amend",
    call2: "git commit --amend",
    step2: "s2-git-commit-2",
   },
  ];
  for (const tc of cases) {
   const skill = `---\nname: ${tc.name}\ndescription: ${tc.name}.\n---\n\n${tc.body}\n`;
   const res = compileSkill(skill, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.report.shadowSafety?.passed).toBe(true);

   const flowText = res.files[`${tc.name}.md`]!.replace(/^state:\s*shadow\s*$/gm, "state: active");
   const parsed = inspectFlow(flowText, `${tc.name}.md`, "pack", true);
   if ("message" in parsed) throw new Error(parsed.message);
   let calls = 0;
   const rt = createFlowRuntime({
    log: () => {},
    persist: () => {},
    notify: () => {},
    config: () => DEFAULT_CONFIG,
    toolCalls: () => calls,
    paused: () => false,
   });
   rt.sync([parsed.flow]);
   rt.start("prompt", { text: tc.name });

   calls++;
   rt.start("tool", { tool: "bash", command: tc.call1 });
   expect(rt.guardTool({ tool: "bash", command: tc.call1 }, "c1")).toBeUndefined();
   rt.result("c1", "ok", false);
   rt.turn();
   expect(rt.activeFlows()).toEqual([{ key: `pack/${tc.name}`, step: tc.step2 }]);

   calls++;
   rt.start("tool", { tool: "bash", command: tc.call2 });
   expect(rt.guardTool({ tool: "bash", command: tc.call2 }, "c2")).toBeUndefined();
   rt.result("c2", "ok", false);
   rt.turn();
   expect(rt.activeFlows()).toEqual([]);
  }
 });
});

describe("D1 Phase 2: Iteration 4 Challenger 5 regression suite", () => {
 function runFlowSeq(flowText: string, name: string, promptText: string) {
  const parsed = inspectFlow(flowText.replace(/^state:\s*shadow\s*$/gm, "state: active"), `${name}.md`, "pack", true);
  if ("message" in parsed) throw new Error(parsed.message);
  let calls = 0;
  const rt = createFlowRuntime({
   log: () => {},
   persist: () => {},
   notify: () => {},
   config: () => DEFAULT_CONFIG,
   toolCalls: () => calls,
   paused: () => false,
  });
  rt.sync([parsed.flow]);
  rt.start("prompt", { text: promptText });
  return {
   flow: parsed.flow,
   rt,
   step(fields: { tool: string; command?: string; path?: string }, text = "ok", isError = false) {
    calls++;
    rt.start("tool", fields);
    const guard = rt.guardTool(fields, `c${calls}`);
    if (!guard) rt.result(`c${calls}`, text, isError);
    rt.turn();
    return { guard, active: rt.activeFlows() };
   },
  };
 }

 test("Challenge 1: bounded quantifiers {m,n} in path-only reflex:step and comma-AND guards parse as kind: 'and' and pass shadow safety", () => {
  for (const pathPattern of [
   "^src/[a-z]{2,4}\\.ts$",
   "^migrations/[0-9]{1,3}_[a-z]+\\.sql$",
   "^(?:src|lib)/[a-z]{1,2}\\.ts$",
  ]) {
   const skill = `---\nname: quant-path\ndescription: Quantifier path.\n---\n\n<!-- reflex:step name=s1 path="${pathPattern}" idempotent=false body="Edit matching file." -->\n`;
   const res = compileSkill(skill, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);
   const pf = inspectFlow(res.files["quant-path.md"]!, "quant-path.md", "pack", true);
   if ("message" in pf) throw new Error(pf.message);
   expect(pf.flow.steps.find((s) => s.name === "s1-s1")?.act?.kind).toBe("and");
  }
 });

 test("Challenge 2: single-word CLI + flags, positional prefixes, punctuation subsumption, wrappers, and interleaved overlaps never self-skip", () => {
  const cases: { name: string; body: string; call1: string; call2: string; step2: string }[] = [
   { name: "pytest-flag-bare", body: "1. Run `pytest -q`.\n2. Run `pytest`.", call1: "pytest -q", call2: "pytest", step2: "s2-pytest" },
   { name: "pytest-bare-flag", body: "1. Run `pytest`.\n2. Run `pytest -q`.", call1: "pytest -q", call2: "pytest -q", step2: "s2-pytest-q" },
   { name: "vitest-run-bare", body: "1. Run `vitest --run`.\n2. Run `vitest`.", call1: "vitest --run", call2: "vitest", step2: "s2-vitest" },
   { name: "tsc-noemit-bare", body: "1. Run `tsc --noEmit`.\n2. Run `tsc`.", call1: "tsc --noEmit", call2: "tsc", step2: "s2-tsc" },
   { name: "node-test-bare", body: "1. Run `node --test`.\n2. Run `node`.", call1: "node --test", call2: "node", step2: "s2-node" },
   { name: "bun-test-unit-bare", body: "1. Run `bun test unit`.\n2. Run `bun test`.", call1: "bun test unit", call2: "bun test", step2: "s2-bun-test" },
   { name: "bun-test-bare-unit", body: "1. Run `bun test`.\n2. Run `bun test unit`.", call1: "bun test unit", call2: "bun test unit", step2: "s2-test-unit" },
   { name: "npm-build-prod", body: "1. Run `npm run build:prod`.\n2. Run `npm run build`.", call1: "npm run build:prod", call2: "npm run build", step2: "s2-run-build" },
   { name: "py3-pytest", body: "1. Run `python3 -m pytest`.\n2. Run `pytest`.", call1: "python3 -m pytest", call2: "pytest", step2: "s2-pytest" },
  ];
  for (const tc of cases) {
   const res = compileSkill(`---\nname: ${tc.name}\ndescription: ${tc.name}.\n---\n\n${tc.body}\n`, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.report.shadowSafety?.passed).toBe(true);
   const sim = runFlowSeq(res.files[`${tc.name}.md`]!, tc.name, tc.name);
   const r1 = sim.step({ tool: "bash", command: tc.call1 });
   expect(r1.guard).toBeUndefined();
   expect(r1.active).toEqual([{ key: `pack/${tc.name}`, step: tc.step2 }]);
   const r2 = sim.step({ tool: "bash", command: tc.call2 });
   expect(r2.guard).toBeUndefined();
   expect(r2.active).toEqual([]);
  }
 });

 test("Challenge 2 interleaved: git status -> bun test unit -> bun test does not bridge-skip step 3", () => {
  const name = "interleaved-chain";
  const res = compileSkill(
   `---\nname: ${name}\ndescription: ${name}.\n---\n\n1. Run \`git status\`.\n2. Run \`bun test unit\`.\n3. Run \`bun test\`.\n`,
   "SKILL.md",
  );
  expect(res.report.admitted).toBe(true);
  const sim = runFlowSeq(res.files[`${name}.md`]!, name, name);
  const r1 = sim.step({ tool: "bash", command: "git status && bun test unit" });
  expect(r1.guard).toBeUndefined();
  expect(r1.active).toEqual([{ key: `pack/${name}`, step: "s3-bun-test" }]);
  const r2 = sim.step({ tool: "bash", command: "bun test" });
  expect(r2.guard).toBeUndefined();
  expect(r2.active).toEqual([]);
 });

 test("Challenge 3: overlapping or differing-tool path steps never chain and x.success is never bypassed in chains", () => {
  // Overlapping/differing-tool path steps
  const pathSkills = [
   {
    name: "path-diff-tool",
    body: '<!-- reflex:step name=e1 tool="edit|write" path="^src/" body="E1." -->\n<!-- reflex:step name=e2 tool="Write" path="^src/" body="E2." -->',
    c1: { tool: "Write", path: "src/a.ts" },
    c2: { tool: "Write", path: "src/a.ts" },
   },
   {
    name: "path-overlap",
    body: '<!-- reflex:step name=e1 path="^src/a\\.ts$" body="E1." -->\n<!-- reflex:step name=e2 path="^src/" body="E2." -->',
    c1: { tool: "edit", path: "src/a.ts" },
    c2: { tool: "edit", path: "src/b.ts" },
   },
  ];
  for (const ps of pathSkills) {
   const res = compileSkill(`---\nname: ${ps.name}\ndescription: ${ps.name}.\n---\n\n${ps.body}\n`, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   const sim = runFlowSeq(res.files[`${ps.name}.md`]!, ps.name, ps.name);
   const r1 = sim.step(ps.c1);
   expect(r1.guard).toBeUndefined();
   expect(r1.active).toEqual([{ key: `pack/${ps.name}`, step: "s2-e2" }]);
   const r2 = sim.step(ps.c2);
   expect(r2.guard).toBeUndefined();
   expect(r2.active).toEqual([]);
  }

  // x.success preservation: git status -> bun test (success="PASS_MARKER")
  const succName = "succ-preserve";
  const succRes = compileSkill(
   `---\nname: ${succName}\ndescription: ${succName}.\n---\n\n<!-- reflex:step name=s1 command="git status" body="Check git." -->\n<!-- reflex:step name=s2 command="bun test" success="PASS_MARKER" body="Verify PASS_MARKER." -->\n`,
   "SKILL.md",
  );
  expect(succRes.report.admitted).toBe(true);
  const succSim = runFlowSeq(succRes.files[`${succName}.md`]!, succName, succName);
  const s1Res = succSim.step({ tool: "bash", command: "git status && bun test" }, "1 fail");
  expect(s1Res.active).toEqual([{ key: `pack/${succName}`, step: "s2-s2" }]);
  const s2Fail = succSim.step({ tool: "bash", command: "bun test" }, "1 fail");
  expect(s2Fail.active).toEqual([{ key: `pack/${succName}`, step: "s2-s2" }]);
  const s2Ok = succSim.step({ tool: "bash", command: "bun test" }, "PASS_MARKER");
  expect(s2Ok.active).toEqual([]);
 });

 test("positive compound bash chaining: distinct steps npm test -> git commit -> gh pr create complete in one compound call", () => {
  const name = "compound-chain";
  const res = compileSkill(
   `---\nname: ${name}\ndescription: ${name}.\n---\n\n1. Run \`npm test\`.\n2. Run \`git commit\`.\n3. Run \`gh pr create\`.\n`,
   "SKILL.md",
  );
  expect(res.report.admitted).toBe(true);
  const sim = runFlowSeq(res.files[`${name}.md`]!, name, name);
  const r = sim.step({ tool: "bash", command: "npm test && git commit -m x && gh pr create --draft --base main" });
  expect(r.guard).toBeUndefined();
  expect(r.active).toEqual([]);
 });

 test("Challenge 4: directive '=' attributes have byte-for-byte escape parity with ':' for \\d, \\[, \\\\, and quotes", () => {
  const cases: { key: string; raw: string; expected: string }[] = [
   { key: "path", raw: "^migrations/\\d+_[a-z]+\\.sql$", expected: "^migrations/\\d+_[a-z]+\\.sql$" },
   { key: "path", raw: "^src/\\[id\\]/page\\.tsx$", expected: "^src/\\[id\\]/page\\.tsx$" },
   { key: "path", raw: "^src\\\\core\\\\.*\\.ts$", expected: "^src\\\\core\\\\.*\\.ts$" },
   { key: "path", raw: "^src\\\\core\\\\", expected: "^src\\\\core\\\\" },
   { key: "body", raw: 'Say \\"hello\\" and \\\'ok\\\'', expected: 'Say "hello" and \'ok\'' },
   { key: "match", raw: "command~bun\\s+test\\w+", expected: "command~bun\\s+test\\w+" },
  ];
  for (const c of cases) {
   const eqSkill =
    c.key === "match"
     ? `<!-- reflex:rule on=tool match="${c.raw}" do=block body="No." -->`
     : `<!-- reflex:step name=s1 ${c.key}="${c.raw}" ${c.key === "body" ? 'command="echo ok"' : 'body="Go."'} -->`;
   const colSkill =
    c.key === "match"
     ? `<!-- reflex:rule on: tool; match: "${c.raw}"; do: block; body: "No." -->`
     : `<!-- reflex:step name: s1; ${c.key}: "${c.raw}"; ${c.key === "body" ? 'command: "echo ok"' : 'body: "Go."'} -->`;
   const pEq = parseDirectives(eqSkill);
   const pCol = parseDirectives(colSkill);
   expect(pEq.errors).toEqual([]);
   expect(pCol.errors).toEqual([]);
   if (c.key === "match") {
    expect(pEq.rules[0]?.match).toBe(c.expected);
    expect(pEq.rules[0]?.match).toBe(pCol.rules[0]?.match);
   } else {
    const valEq = pEq.steps[0]?.[c.key as "path" | "body"];
    const valCol = pCol.steps[0]?.[c.key as "path" | "body"];
    expect(valEq).toBe(c.expected);
    expect(valEq).toBe(valCol);
   }
  }

  for (const [name, pat] of [
   ["bracket-route", "^src/\\[id\\]/page\\.tsx$"],
   ["win-backslash", "^src\\\\core\\\\.*\\.ts$"],
  ] as const) {
   const res = compileSkill(
    `---\nname: ${name}\ndescription: ${name}.\n---\n\n<!-- reflex:step name=edit-target path="${pat}" idempotent=false body="Edit route." -->\n`,
    "SKILL.md",
   );
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.files[`${name}.md`]).toContain(`path~${pat}`);
  }
 });

 test("samplePathLiteral / pickClassChar handles [q-z], [^a-z], escape classes, and ^(?!.*(?:app|file)).*\\.ts$", () => {
  for (const pathPattern of [
   "^docs/[q-z]+\\.md$",
   "^src/[0-9a-f]{4}\\.ts$",
   "^src/[2-9]{2}\\.ts$",
   "^src/[^a-z0-9]+\\.ts$",
   "^src/[^a-z]+\\.ts$",
   "^src/[\\d]+_[\\W]+\\.ts$",
   "^(?!.*(?:app|file)).*\\.ts$",
   "^apps/(?!.*(?:app\\.ts|file)).*\\.ts$",
  ]) {
   const skill = `---\nname: synth-edge\ndescription: Edge path synthesis.\n---\n\n<!-- reflex:step name=edit-target path="${pathPattern}" idempotent=false body="Edit matching file." -->\n`;
   const res = compileSkill(skill, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);
  }
 });
});

describe("D1 Phase 2: Iteration 5 regression suite", () => {
 function runFlowSeq(flowText: string, name: string, promptText: string) {
  const parsed = inspectFlow(flowText.replace(/^state:\s*shadow\s*$/gm, "state: active"), `${name}.md`, "pack", true);
  if ("message" in parsed) throw new Error(parsed.message);
  let calls = 0;
  const rt = createFlowRuntime({
   log: () => {},
   persist: () => {},
   notify: () => {},
   config: () => DEFAULT_CONFIG,
   toolCalls: () => calls,
   paused: () => false,
  });
  rt.sync([parsed.flow]);
  rt.start("prompt", { text: promptText });
  return {
   flow: parsed.flow,
   rt,
   step(fields: { tool: string; command?: string; path?: string }, text = "ok", isError = false) {
    calls++;
    rt.start("tool", fields);
    const guard = rt.guardTool(fields, `c${calls}`);
    if (!guard) rt.result(`c${calls}`, text, isError);
    rt.turn();
    return { guard, active: rt.activeFlows() };
   },
  };
 }

 test("Bug 1: wrapper/runner/env-prefix + flagged CLI and :suffix + requires never self-skip step 2 on 1 call", () => {
  const cases: { name: string; body: string; call1: string; call2: string; step2: string }[] = [
   { name: "uv-run-pytest", body: "1. Run `uv run pytest`.\n2. Run `pytest -q`.", call1: "uv run pytest -q", call2: "pytest -q", step2: "s2-pytest-q" },
   { name: "py3-m-pytest-q", body: "1. Run `python3 -m pytest`.\n2. Run `pytest -q`.", call1: "python3 -m pytest -q", call2: "pytest -q", step2: "s2-pytest-q" },
   { name: "bunx-vitest-run", body: "1. Run `bunx vitest`.\n2. Run `vitest --run`.", call1: "bunx vitest --run", call2: "vitest --run", step2: "s2-vitest-run" },
   { name: "npx-tsc-noemit", body: "1. Run `npx tsc`.\n2. Run `tsc --noEmit`.", call1: "npx tsc --noEmit", call2: "tsc --noEmit", step2: "s2-tsc-noemit" },
   {
    name: "env-prefix-pytest",
    body: '<!-- reflex:step name=s1 command="FOO=1 pytest" body="Run FOO=1 pytest." -->\n<!-- reflex:step name=s2 command="pytest -q" body="Run pytest -q." -->',
    call1: "FOO=1 pytest -q",
    call2: "pytest -q",
    step2: "s2-s2",
   },
   {
    name: "lint-suffix-requires",
    body: '<!-- reflex:step name=s1 command="npm run lint:fix" body="Fix lint." -->\n<!-- reflex:step name=s2 command="npm run lint" requires="--strict" body="Run strict lint." -->',
    call1: "npm run lint:fix --strict",
    call2: "npm run lint --strict",
    step2: "s2-s2",
   },
  ];
  for (const tc of cases) {
   const res = compileSkill(`---\nname: ${tc.name}\ndescription: ${tc.name}.\n---\n\n${tc.body}\n`, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   const sim = runFlowSeq(res.files[`${tc.name}.md`]!, tc.name, tc.name);
   const r1 = sim.step({ tool: "bash", command: tc.call1 });
   expect(r1.guard).toBeUndefined();
   expect(r1.active).toEqual([{ key: `pack/${tc.name}`, step: tc.step2 }]);
   const r2 = sim.step({ tool: "bash", command: tc.call2 });
   expect(r2.guard).toBeUndefined();
   expect(r2.active).toEqual([]);
  }
 });

 test("Bug 2: commas in s.success, s.fail (red-green), chained s.success, and ir.loop.until parse as distinct matchers and pass shadow safety", () => {
  // Single-step red-green with commas in both s.fail and s.success
  const rgSkill = `---\nname: rg-comma\ndescription: Red-green comma.\n---\n\n<!-- reflex:step name=s1 command="bun test" red-green=true fail="1 fail, 0 err" success="0 fail, 0 err" body="Run bun test (1 fail, 0 err -> 0 fail, 0 err)." -->\n`;
  const rgRes = compileSkill(rgSkill, "SKILL.md");
  expect(rgRes.report.admitted).toBe(true);
  expect(rgRes.report.problems).toEqual([]);
  expect(rgRes.report.shadowSafety?.passed).toBe(true);
  expect(rgRes.report.shadowSafety?.pass2Done).toBe(true);

  const rgParsed = inspectFlow(rgRes.files["rg-comma.md"]!, "rg-comma.md", "pack", true);
  if ("message" in rgParsed) throw new Error(rgParsed.message);
  const rgStep = rgParsed.flow.steps.find((s) => s.name === "s1-s1")!;
  expect(rgStep.ok[0]!.when.map((w) => w.field)).toEqual(["command", "text"]);
  expect(rgStep.fail[0]!.when.map((w) => w.field)).toEqual(["command", "text"]);

  const rgSim = runFlowSeq(rgRes.files["rg-comma.md"]!, "rg-comma", "rg-comma");
  const red = rgSim.step({ tool: "bash", command: "bun test" }, "1 fail, 0 err", true);
  expect(red.active).toEqual([{ key: "pack/rg-comma", step: "s1-s1" }]);
  const miss = rgSim.step({ tool: "bash", command: "bun test" }, "0 fail, 1 err", false);
  expect(miss.active).toEqual([{ key: "pack/rg-comma", step: "s1-s1" }]);
  const green = rgSim.step({ tool: "bash", command: "bun test" }, "0 fail, 0 err", false);
  expect(green.active).toEqual([]);

  // Multi-step chain starting on s.success with comma
  const chainSkill = `---\nname: chain-comma\ndescription: Chained comma success.\n---\n\n<!-- reflex:step name=s1 command="git status" success="clean, 0 modified" body="Check git status (clean, 0 modified)." -->\n<!-- reflex:step name=s2 command="git commit" body="Commit changes." -->\n`;
  const chainRes = compileSkill(chainSkill, "SKILL.md");
  expect(chainRes.report.admitted).toBe(true);
  expect(chainRes.report.shadowSafety?.passed).toBe(true);
  const cSim1 = runFlowSeq(chainRes.files["chain-comma.md"]!, "chain-comma", "chain-comma");
  expect(cSim1.step({ tool: "bash", command: "git status" }, "clean, 0 modified").active).toEqual([{ key: "pack/chain-comma", step: "s2-s2" }]);
  expect(cSim1.step({ tool: "bash", command: "git commit -m ok" }, "ok").active).toEqual([]);
  const cSim2 = runFlowSeq(chainRes.files["chain-comma.md"]!, "chain-comma", "chain-comma");
  expect(cSim2.step({ tool: "bash", command: "git status && git commit -m ok" }, "clean, 0 modified").active).toEqual([]);

  // Loop until with comma (and exit-check success with comma) via mode: "ir"
  const loopSkill = `---\nname: loop-comma\ndescription: Loop comma.\n---\n\n1. Inspect queue with \`gh issue list\` until output says \`0 open, 0 pending\`.\n2. Fix item with \`bun test\`.\n3. Final check \`bun run check\` (expect \`0 fail, 0 err\`).\n`;
  const loopIr = {
   trigger: ["loop-comma"],
   steps: [
    { name: "list", command: "gh issue list", idempotent: true, body: "Run `gh issue list`.", cites: [6] },
    { name: "fix", command: "bun test", idempotent: true, body: "Run `bun test`.", cites: [7] },
    { name: "verify", command: "bun run check", success: "0 fail, 0 err", idempotent: true, body: "Run `bun run check`.", cites: [8] },
   ],
   loop: { from: "list", to: "fix", until: "0 open, 0 pending" },
   done: { body: "Done.", cites: [8] },
   blocks: [],
   moments: [],
   residual: [],
  };
  const loopRes = compileSkill(loopSkill, "SKILL.md", { mode: "ir", ir: loopIr });
  expect(loopRes.report.admitted).toBe(true);
  expect(loopRes.report.problems).toEqual([]);
  expect(loopRes.report.shadowSafety?.passed).toBe(true);
  expect(loopRes.report.shadowSafety?.pass2Done).toBe(true);
  const loopParsed = inspectFlow(loopRes.files["loop-comma.md"]!, "loop-comma.md", "pack", true);
  if ("message" in loopParsed) throw new Error(loopParsed.message);
  const listStep = loopParsed.flow.steps.find((s) => s.name === "s1-list")!;
  expect(listStep.ok.some((o) => o.when.length === 2 && o.when[0]!.field === "command" && o.when[1]!.field === "text" && o.when[1]!.regex.test("0 open, 0 pending"))).toBe(true);
  const verifyStep = loopParsed.flow.steps.find((s) => s.name === "s3-verify")!;
  expect(verifyStep.ok[0]!.when.map((w) => w.field)).toEqual(["command", "text"]);
 });

 test("a terminal loop returns to its start until the exit marker completes the flow", () => {
  const skill = "---\nname: terminal-loop\ndescription: Process queued items.\n---\n\n1. Inspect queue with `gh issue list` until `queue empty`.\n2. Process the issue using `bun test`.\n";
  const { ir } = compileSkill(skill, "SKILL.md");
  const loop = { from: ir.steps[0]!.name, to: ir.steps[1]!.name, until: "queue empty" };
  const result = compileSkill(skill, "SKILL.md", { ir: { ...ir, loop } });
  expect(result.report.problems).toEqual([]);
  expect(result.report.shadowSafety?.pass2Done).toBe(true);
  const run = runFlowSeq(result.files["terminal-loop.md"]!, "terminal-loop", "terminal-loop");
  expect(run.step({ tool: "bash", command: "gh issue list" }, "one open issue").active.map((flow) => flow.step))
   .toEqual([`s2-${loop.to}`]);
  expect(run.step({ tool: "bash", command: "bun test" }, "ok").active.map((flow) => flow.step))
   .toEqual([`s1-${loop.from}`]);
  expect(run.step({ tool: "bash", command: "gh issue list" }, "queue empty").active).toEqual([]);
 });

 test("Low: path-only reflex:guard passes gate() without inventing bash and blocks matching edits", () => {
  const standalone = `---\nname: mig-guard\ndescription: Guard migrations.\n---\n\n<!-- reflex:guard path="^migrations/[0-9]{1,3}_[a-z]+\\.sql$" body="No migrations." -->\n`;
  const res = compileSkill(standalone, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.report.problems).toEqual([]);
  expect(res.report.shadowSafety?.passed).toBe(true);
  expect(res.ir.blocks[0]?.command).toBe("");
  const blockFile = Object.keys(res.files).find((f) => f.startsWith("block-01-"))!;
  expect(blockFile).toBeDefined();
  expect(blockFile).not.toContain("bash");

  const parsedRule = parseReflex(res.files[blockFile]!.replace(/^state:\s*shadow\s*$/gm, "state: active"), blockFile, "pack");
  if ("message" in parsedRule) throw new Error(parsedRule.message);
  expect(parsedRule.match.kind).toBe("and");
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };
  expect(evaluate([parsedRule], { event: "tool", fields: { tool: "edit", path: "migrations/001_init.sql" } }, cfg).block?.reflex.id).toBe(parsedRule.id);
  expect(evaluate([parsedRule], { event: "tool", fields: { tool: "Write", path: "migrations/12_users.sql" } }, cfg).block?.reflex.id).toBe(parsedRule.id);
  expect(evaluate([parsedRule], { event: "tool", fields: { tool: "edit", path: "src/app.ts" } }, cfg).block).toBeUndefined();

  // Combined with posture=strict + flow step
  const strictSkill = `---\nname: mig-strict\ndescription: Guard migrations in strict mode.\n---\n\n<!-- reflex:profile posture=strict -->\n<!-- reflex:guard path="^migrations/[0-9]{1,3}_[a-z]+\\.sql$" body="No migrations." -->\n1. Run \`bun test\`.\n`;
  const strictRes = compileSkill(strictSkill, "SKILL.md");
  expect(strictRes.report.admitted).toBe(true);
  expect(strictRes.report.problems).toEqual([]);
  expect(strictRes.report.shadowSafety?.passed).toBe(true);
  const strictBlockFile = Object.keys(strictRes.files).find((f) => f.startsWith("block-01-"))!;
  expect(strictRes.files[strictBlockFile]!).toContain("when: flow:pack/mig-strict");
 });
});

describe("D1 Phase 2: Iteration 6 regression suite", () => {
 function runFlowSeq(flowText: string, name: string, promptText: string) {
  const parsed = inspectFlow(flowText.replace(/^state:\s*shadow\s*$/gm, "state: active"), `${name}.md`, "pack", true);
  if ("message" in parsed) throw new Error(parsed.message);
  let calls = 0;
  const rt = createFlowRuntime({
   log: () => {},
   persist: () => {},
   notify: () => {},
   config: () => DEFAULT_CONFIG,
   toolCalls: () => calls,
   paused: () => false,
  });
  rt.sync([parsed.flow]);
  rt.start("prompt", { text: promptText });
  return {
   flow: parsed.flow,
   rt,
   step(fields: { tool: string; command?: string; path?: string }, text = "ok", isError = false) {
    calls++;
    rt.start("tool", fields);
    const guard = rt.guardTool(fields, `c${calls}`);
    if (!guard) rt.result(`c${calls}`, text, isError);
    rt.turn();
    return { guard, active: rt.activeFlows() };
   },
  };
 }

 test("Bug 1: path + unless= reflex:guard (anchored, unanchored, tool+path, comma unless) exempts matching paths", () => {
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };

  // Anchored path-only + unless
  const anchored = compileSkill(
   '---\nname: g-path-unless\ndescription: Guard src.\n---\n\n<!-- reflex:guard path="^src/.*\\.ts$" unless="generated" body="Do not edit src unless generated." -->\n',
   "SKILL.md",
  );
  expect(anchored.report.admitted).toBe(true);
  expect(anchored.report.shadowSafety?.passed).toBe(true);
  const f1 = Object.keys(anchored.files).find((f) => f.startsWith("block-01-"))!;
  const r1 = parseReflex(anchored.files[f1]!.replace(/^state:\s*shadow\s*$/gm, "state: active"), f1, "pack");
  if ("message" in r1) throw new Error(r1.message);
  expect(evaluate([r1], { event: "tool", fields: { tool: "edit", path: "src/app.ts" } }, cfg).block?.reflex.id).toBe(r1.id);
  expect(evaluate([r1], { event: "tool", fields: { tool: "edit", path: "src/generated/types.ts" } }, cfg).block).toBeUndefined();
  expect(evaluate([r1], { event: "tool", fields: { tool: "edit", path: "other/src/app.ts" } }, cfg).block).toBeUndefined();

  // Unanchored path-only + unless with comma
  const unanchored = compileSkill(
   '---\nname: g-unanchored-unless\ndescription: Guard sql.\n---\n\n<!-- reflex:guard path="\\.sql$" unless="seed, tmp" body="Do not edit sql unless seed, tmp." -->\n',
   "SKILL.md",
  );
  expect(unanchored.report.admitted).toBe(true);
  const f2 = Object.keys(unanchored.files).find((f) => f.startsWith("block-01-"))!;
  const r2 = parseReflex(unanchored.files[f2]!.replace(/^state:\s*shadow\s*$/gm, "state: active"), f2, "pack");
  if ("message" in r2) throw new Error(r2.message);
  expect(evaluate([r2], { event: "tool", fields: { tool: "Write", path: "db/001.sql" } }, cfg).block?.reflex.id).toBe(r2.id);
  expect(evaluate([r2], { event: "tool", fields: { tool: "Write", path: "db/seed, tmp/001.sql" } }, cfg).block).toBeUndefined();
  expect(evaluate([r2], { event: "tool", fields: { tool: "Write", path: "src/app.ts" } }, cfg).block).toBeUndefined();

  // Explicit tool + path + unless
  const toolPath = compileSkill(
   '---\nname: g-tool-path-unless\ndescription: Guard Edit/Write src.\n---\n\n<!-- reflex:guard tool="Edit|Write" path="^src/.*\\.ts$" unless="generated" body="Do not Edit/Write src unless generated." -->\n',
   "SKILL.md",
  );
  expect(toolPath.report.admitted).toBe(true);
  const f3 = Object.keys(toolPath.files).find((f) => f.startsWith("block-01-"))!;
  const r3 = parseReflex(toolPath.files[f3]!.replace(/^state:\s*shadow\s*$/gm, "state: active"), f3, "pack");
  if ("message" in r3) throw new Error(r3.message);
  expect(evaluate([r3], { event: "tool", fields: { tool: "Edit", path: "src/app.ts" } }, cfg).block?.reflex.id).toBe(r3.id);
  expect(evaluate([r3], { event: "tool", fields: { tool: "Edit", path: "src/generated/types.ts" } }, cfg).block).toBeUndefined();
  expect(evaluate([r3], { event: "tool", fields: { tool: "Read", path: "src/app.ts" } }, cfg).block).toBeUndefined();
 });

 test("Bug 2: tool-only reflex:guard emits tool-only matcher without command~ and enforces in evaluate()", () => {
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };
  const res = compileSkill(
   '---\nname: g-tool-only\ndescription: Block edits.\n---\n\n<!-- reflex:guard tool="Edit|Write" body="No edits allowed." -->\n',
   "SKILL.md",
  );
  expect(res.report.admitted).toBe(true);
  expect(res.report.problems).toEqual([]);
  expect(res.report.shadowSafety?.passed).toBe(true);
  expect(res.ir.blocks[0]?.command).toBe("");
  const f = Object.keys(res.files).find((k) => k.startsWith("block-01-"))!;
  expect(f).not.toContain("bash");
  expect(res.files[f]).not.toContain("command~");
  expect(res.files[f]).toContain("match: tool~^(?:Edit|Write)$");

  const rule = parseReflex(res.files[f]!.replace(/^state:\s*shadow\s*$/gm, "state: active"), f, "pack");
  if ("message" in rule) throw new Error(rule.message);
  expect(evaluate([rule], { event: "tool", fields: { tool: "Edit", path: "src/app.ts" } }, cfg).block?.reflex.id).toBe(rule.id);
  expect(evaluate([rule], { event: "tool", fields: { tool: "Write", path: "src/app.ts" } }, cfg).block?.reflex.id).toBe(rule.id);
  expect(evaluate([rule], { event: "tool", fields: { tool: "Read", path: "src/app.ts" } }, cfg).block).toBeUndefined();

  // With unless=
  const resUnless = compileSkill(
   '---\nname: g-tool-unless\ndescription: Block Edit only.\n---\n\n<!-- reflex:guard tool="Edit|Write" unless="Write" body="No Edit unless Write." -->\n',
   "SKILL.md",
  );
  expect(resUnless.report.admitted).toBe(true);
  const fU = Object.keys(resUnless.files).find((k) => k.startsWith("block-01-"))!;
  const rU = parseReflex(resUnless.files[fU]!.replace(/^state:\s*shadow\s*$/gm, "state: active"), fU, "pack");
  if ("message" in rU) throw new Error(rU.message);
  expect(evaluate([rU], { event: "tool", fields: { tool: "Edit" } }, cfg).block?.reflex.id).toBe(rU.id);
  expect(evaluate([rU], { event: "tool", fields: { tool: "Write" } }, cfg).block).toBeUndefined();
 });

 test("Bug 3: tool-only reflex:step (Read, Grep, ast_grep, edit|write) standalone and chained passes gate() and shadow-safety", () => {
  for (const [toolSpec, sampleTool] of [
   ["Read", "Read"],
   ["Grep", "Grep"],
   ["ast_grep", "ast_grep"],
   ["edit|write", "edit"],
  ] as const) {
   const skill = `---\nname: tool-step-chain\ndescription: Tool step then test.\n---\n\n<!-- reflex:step name=step-one tool="${toolSpec}" idempotent=true body="Inspect via ${toolSpec}." -->\n<!-- reflex:step name=step-two command="bun test" idempotent=true body="Run tests." -->\n`;
   const res = compileSkill(skill, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);

   const flowText = res.files["tool-step-chain.md"]!;
   expect(flowText).toContain(`act: tool~^(?:${toolSpec})$`);
   expect(flowText).toContain(`ok: tool~^(?:${toolSpec})$ => s1=yes`);
   expect(flowText).not.toContain(`tool~^(?:${toolSpec})$,command~`);

   const sim = runFlowSeq(flowText, "tool-step-chain", "tool-step-chain");
   const r1 = sim.step({ tool: sampleTool });
   expect(r1.guard).toBeUndefined();
   expect(r1.active).toEqual([{ key: "pack/tool-step-chain", step: "s2-step-two" }]);
   const r2 = sim.step({ tool: "bash", command: "bun test" });
   expect(r2.guard).toBeUndefined();
   expect(r2.active).toEqual([]);
  }

  // Standalone tool-only step
  const standalone = compileSkill(
   '---\nname: tool-step-solo\ndescription: Read only.\n---\n\n<!-- reflex:step name=read-file tool="Read" idempotent=true body="Read file." -->\n',
   "SKILL.md",
  );
  expect(standalone.report.admitted).toBe(true);
  expect(standalone.report.shadowSafety?.passed).toBe(true);
  expect(standalone.report.shadowSafety?.pass2Done).toBe(true);
  expect(standalone.files["tool-step-solo.md"]).toContain("act: tool~^(?:Read)$");
 });

 test("Bug 4: --ir idempotent non-shell step with command='' never injects |) into act: or command~\\b\\b into ok:", () => {
  const skill = "---\nname: ir-empty-cmd\ndescription: IR non-shell step.\n---\n\n1. Read src.\n2. Run `bun test`.\n";
  const ir = {
   trigger: ["ir-empty-cmd"],
   steps: [
    { name: "read-src", command: "", tool: "Read", idempotent: true, body: "Read src.", cites: [6] },
    { name: "run-test", command: "bun test", idempotent: true, body: "Run bun test.", cites: [7] },
   ],
   done: { body: "Done.", cites: [7] },
   blocks: [],
   moments: [],
   residual: [],
  };
  const res = compileSkill(skill, "SKILL.md", { mode: "ir", ir });
  expect(res.report.admitted).toBe(true);
  expect(res.report.problems).toEqual([]);
  expect(res.report.shadowSafety?.passed).toBe(true);
  expect(res.report.shadowSafety?.pass2Done).toBe(true);

  const flowText = res.files["ir-empty-cmd.md"]!;
  expect(flowText).not.toContain("|)");
  expect(flowText).not.toContain("command~\\b\\b");
  expect(flowText).toContain("act: tool~^(?:Read)$");
  expect(flowText).toContain("act: command~(?:^|[\\n;&|(]\\s*)(?:bun\\s+test)(?![\\w-])");
 });

 test("Bug 5 + Finding 1: commas in s.command (cmdRe/invokes) and b.unless escape cleanly in multi-matchers", () => {
  const skill = `---\nname: cmd-comma\ndescription: Command with comma.\n---\n\n<!-- reflex:step name=check-k8s command="kubectl get po,svc" success="Running" idempotent=true body="Check pods and services (Running)." -->\n<!-- reflex:guard tool="bash" command="git push" unless="--force, --dry" body="Never push unless --force, --dry." -->\n`;
  const res = compileSkill(skill, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.report.problems).toEqual([]);
  expect(res.report.shadowSafety?.passed).toBe(true);
  expect(res.report.shadowSafety?.pass2Done).toBe(true);

  const flowText = res.files["cmd-comma.md"]!;
  expect(flowText).toContain("kubectl\\s+get\\s+po\\,svc");
  const parsed = inspectFlow(flowText, "cmd-comma.md", "pack", true);
  if ("message" in parsed) throw new Error(parsed.message);
  const s1 = parsed.flow.steps.find((s) => s.name === "s1-check-k8s")!;
  expect(s1.ok[0]!.when.map((w) => w.field)).toEqual(["command", "text"]);

  const sim = runFlowSeq(flowText, "cmd-comma", "cmd-comma");
  expect(sim.step({ tool: "bash", command: "kubectl get po,svc" }, "Pending").active).toEqual([{ key: "pack/cmd-comma", step: "s1-check-k8s" }]);
  expect(sim.step({ tool: "bash", command: "kubectl get po,svc" }, "Running").active).toEqual([]);

  const blockFile = Object.keys(res.files).find((k) => k.startsWith("block-01-"))!;
  const rule = parseReflex(res.files[blockFile]!.replace(/^state:\s*shadow\s*$/gm, "state: active"), blockFile, "pack");
  if ("message" in rule) throw new Error(rule.message);
  expect(rule.match.kind).toBe("and");
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };
  expect(evaluate([rule], { event: "tool", fields: { tool: "bash", command: "git push origin main" } }, cfg).block?.reflex.id).toBe(rule.id);
  expect(evaluate([rule], { event: "tool", fields: { tool: "bash", command: "git push --force, --dry" } }, cfg).block).toBeUndefined();
 });

 test("Tier 5 (B3-B7): TAP standalone, digit-prefixed director, moment comma, stacked reflex:step, and advisory+subagent", () => {
  // B3: standalone node --test --test-reporter=tap without | grep compiles and passes gate
  const tapSkill = "---\nname: tap-skill\ndescription: Run TAP tests.\n---\n\n1. Run `node --test --test-reporter=tap test/a.test.js` and check for `# pass N` and `# fail 0`.\n";
  const tapRes = compileSkill(tapSkill, "SKILL.md");
  expect(tapRes.report.admitted).toBe(true);
  expect(tapRes.report.problems).toEqual([]);

  // B4: digit-prefixed skill name + director: true emits valid [a-z]-prefixed flow IDs and clean run: identity
  const digitDirSkill = `---
name: 2fa-setup
description: Configure two-factor auth.
---

<!-- reflex:profile posture=shadow-guided director=true -->
1. Run \`bun run lint\`.
2. Run \`bun test\`.
`;
  const digitRes = compileSkill(digitDirSkill, "SKILL.md");
  expect(digitRes.report.admitted).toBe(true);
  expect(digitRes.report.problems).toEqual([]);
  const digitFlows = Object.entries(digitRes.files)
   .filter(([, c]) => isFlowFile(c))
   .map(([f, c]) => {
    const p = inspectFlow(c, f, "pack", true);
    if ("message" in p) throw new Error(p.message);
    return p.flow;
   });
  expect(digitFlows.length).toBe(2);
  expect(digitFlows.every((fl) => /^[a-z][a-z0-9_-]{0,47}$/.test(fl.id))).toBe(true);
  const inv = checkFlowInventory(digitFlows);
  expect([...inv.values()].flatMap((c) => c.errors)).toEqual([]);
  expect(digitRes.files["s-2fa-setup.md"]).toContain("run: pack/s-2fa-setup-child");

  // B5: moment output containing ", <word>~..." escapes comma cleanly
  const momentSkill = "---\nname: moment-comma\ndescription: Handle diagnostic output.\n---\n\n- If `err, path~bad` then inspect logs.\n1. Run `bun test`.\n";
  const momentRes = compileSkill(momentSkill, "SKILL.md");
  expect(momentRes.report.admitted).toBe(true);
  expect(momentRes.report.problems).toEqual([]);
  const resFile = Object.keys(momentRes.files).find((k) => k.startsWith("result-01-"))!;
  expect(momentRes.files[resFile]).toContain("match: text~err\\, path~bad");
  const parsedMoment = parseReflex(momentRes.files[resFile]!.replace(/^state:\s*shadow\s*$/gm, "state: active"), resFile, "pack");
  if ("message" in parsedMoment) throw new Error(parsedMoment.message);
  const cfg = { ...DEFAULT_CONFIG, holdout: 0 };
  expect(evaluate([parsedMoment], { event: "result", fields: { text: "err, path~bad", tool: "bash" } }, cfg).inject.length).toBe(1);

  // B6: stacked consecutive <!-- reflex:step ... --> directives claim distinct bodies without duplicating 3rd step
  const stackedSkill = `---
name: stacked-steps
description: Stacked directives above numbered steps.
---

<!-- reflex:step name=step-one command="bun test" -->
<!-- reflex:step name=step-two command="git status" -->
1. Run \`bun test\` first.
2. Check \`git status\`.
`;
  const stackedRes = compileSkill(stackedSkill, "SKILL.md");
  expect(stackedRes.report.admitted).toBe(true);
  expect(stackedRes.ir.steps).toHaveLength(2);
  expect(stackedRes.ir.steps[0]?.name).toBe("step-one");
  expect(stackedRes.ir.steps[0]?.body).toBe("Run `bun test` first.");
  expect(stackedRes.ir.steps[1]?.name).toBe("step-two");
  expect(stackedRes.ir.steps[1]?.body).toBe("Check `git status`.");

  // B7: posture: advisory + subagent: verify-rail | read-only emits zero flows and zero do: block rules
  for (const sub of ["verify-rail", "read-only"] as const) {
   const advSubSkill = `---
name: adv-sub-${sub}
description: Advisory subagent policy.
---

<!-- reflex:profile posture=advisory subagent=${sub} -->
1. Run \`bun test\`.
`;
   const advSubRes = compileSkill(advSubSkill, "SKILL.md");
   expect(advSubRes.report.admitted).toBe(true);
   expect(Object.values(advSubRes.files).some((c) => isFlowFile(c))).toBe(false);
   expect(Object.values(advSubRes.files).some((c) => /^do:\s*block\b/m.test(c))).toBe(false);
  }
 });
});

describe("D1 Phase 2: Round 2 Tier-5 regression suite (R2-1, R2-4)", () => {
 test("R2-1: reflex:step with explicit body= or stacked directives never steals or deletes unrelated numbered steps", () => {
  // P2a: tool-only directive with body= above numbered CLI steps
  const p2a = `---
name: p2a-tool-body
description: Tool directive above CLI steps.
---

<!-- reflex:step name=prep tool="Read" body="Read the codebase first." -->
1. Run \`bun test\`.
2. Run \`git commit\`.
`;
  const rA = compileSkill(p2a, "SKILL.md");
  expect(rA.report.admitted).toBe(true);
  expect(rA.ir.steps.map((s) => s.name)).toEqual(["prep", "bun-test", "git-commit"]);
  expect(rA.ir.steps[0]?.cites).toEqual([6]);

  // P2b: command directive with body= above unrelated numbered CLI steps
  const p2b = `---
name: p2b-cmd-body
description: Command directive with body above unrelated CLI steps.
---

<!-- reflex:step name=list-cwd command="ls ." body="List working directory." -->
1. Run \`bun test\`.
2. Run \`git commit\`.
`;
  const rB = compileSkill(p2b, "SKILL.md");
  expect(rB.report.admitted).toBe(true);
  expect(rB.ir.steps.map((s) => s.name)).toEqual(["list-cwd", "bun-test", "git-commit"]);
  expect(rB.ir.steps[0]?.cites).toEqual([6]);

  // P2c: tool+path directive with body= stacked above command directive without body=
  const p2c = `---
name: p2c-stacked-tool
description: Stacked tool+path above command step.
---

<!-- reflex:step name=read-src tool="Read" path="^src/" body="Inspect src files." -->
<!-- reflex:step name=run-test command="bun test" -->
1. Run \`bun test\` and verify all suites pass.
`;
  const rC = compileSkill(p2c, "SKILL.md");
  expect(rC.report.admitted).toBe(true);
  expect(rC.ir.steps).toHaveLength(2);
  expect(rC.ir.steps[0]).toMatchObject({ name: "read-src", body: "Inspect src files.", cites: [6] });
  expect(rC.ir.steps[1]).toMatchObject({ name: "run-test", body: "Run `bun test` and verify all suites pass.", cites: [7, 8] });

  // P2d: stacked command directives where step 1 claims line 1 and step 2 must not steal unrelated line 2
  const p2d = `---
name: p2d-stacked-cmd
description: Stacked command directives above mixed lines.
---

<!-- reflex:step name=step-one command="bun test" body="Run unit tests." -->
<!-- reflex:step name=step-two command="git status" -->
1. Run \`bun test\` then check status.
2. Run \`git commit\`.
`;
  const rD = compileSkill(p2d, "SKILL.md");
  expect(rD.report.admitted).toBe(true);
  expect(rD.ir.steps.map((s) => s.name)).toEqual(["step-one", "step-two", "git-commit"]);
  expect(rD.ir.steps[1]).toMatchObject({ name: "step-two", command: "git status", body: "Run git status.", cites: [7] });
 });

 test("numbered and explicit steps follow source order with physical citations", () => {
  const skill = `---
name: mixed-order
description: Lint, test and check status.
---

1. Run \`bun lint\`.
<!-- reflex:step name=verify command="bun test" -->
2. Run \`bun test\`.
3. Run \`git status\`.
`;
  const res = compileSkill(skill, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.ir.steps.map(({ command, cites }) => ({ command, cites }))).toEqual([
   { command: "bun lint", cites: [6] },
   { command: "bun test", cites: [7, 8] },
   { command: "git status", cites: [9] },
  ]);
  expect(res.files["mixed-order.md"]).toContain("s1-bun-lint");
  expect(res.files["mixed-order.md"]).toContain("s2-verify");
 });

 test("conditional numbered commands stay in residual prose with a risk warning", () => {
  const skill = `---
name: conditional-workflow
description: Verify the project.
---

1. If lint is configured, run bun lint.
2. Run \`bun typecheck\` only if types are configured.
3. Run \`bun test\`.
`;
  const res = compileSkill(skill, "SKILL.md");
  expect(res.report.admitted).toBe(true);
  expect(res.ir.steps.map((s) => s.command)).toEqual(["bun test"]);
  expect(res.ir.residual).toEqual([
   "1. If lint is configured, run bun lint.",
   "2. Run `bun typecheck` only if types are configured.",
  ]);
  expect(res.report.diagnostics.inlineConditionalRisks.map((risk) => risk.line)).toEqual([6, 7]);
 });

 test("R2-4: posture: strict + director: true emits block-strict-* anti-bypass guard gated on #run-prep", () => {
  for (const [name, body] of [
   ["strict-dir-two", "1. Run `bun test`.\n2. Run `git push`.\n"],
   ["strict-dir-three", "1. Run `bun test`.\n2. Run `git commit`.\n3. Run `git push`.\n"],
  ] as const) {
   const skill = `---\nname: ${name}\ndescription: Strict director anti-bypass.\n---\n\n<!-- reflex:profile posture=strict director=true -->\n${body}`;
   const res = compileSkill(skill, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);
   expect(Object.keys(res.files)).toContain(`${name}-child.md`);
   expect(Object.keys(res.files)).toContain("block-strict-git-push.md");
   const guardText = res.files["block-strict-git-push.md"]!;
   expect(guardText).toContain(`when: flow:pack/${name}#run-prep`);
   expect(guardText).toContain("do: block");

   const activeFlows = Object.entries(res.files)
    .filter(([, c]) => isFlowFile(c))
    .map(([f, c]) => {
     const p = inspectFlow(c.replace(/^state:\s*shadow\s*$/gm, "state: active"), f, "pack", true);
     if ("message" in p) throw new Error(p.message);
     return p.flow;
    });
   const inv = checkFlowInventory(activeFlows);
   expect([...inv.values()].flatMap((c) => c.errors)).toEqual([]);

   const guardRule = parseReflex(guardText.replace(/^state:\s*shadow\s*$/gm, "state: active"), "block-strict-git-push.md", "pack");
   if ("message" in guardRule) throw new Error(guardRule.message);
   const cfg = { ...DEFAULT_CONFIG, holdout: 0 };
   // Blocked while root flow is in #run-prep, allowed once run-prep completes
   expect(
    evaluate([guardRule], { event: "tool", fields: { tool: "bash", command: "git push origin main" } }, cfg, {
     activeFlows: [{ key: `pack/${name}`, step: "run-prep" }, { key: `pack/${name}-child`, step: "s1-bun-test" }],
    }).block?.reflex.id,
   ).toBe(guardRule.id);
   expect(
    evaluate([guardRule], { event: "tool", fields: { tool: "bash", command: "git push origin main" } }, cfg, {
     activeFlows: [{ key: `pack/${name}`, step: name === "strict-dir-two" ? "s1-git-push" : "s2-git-push" }],
    }).block,
   ).toBeUndefined();
  }
 });
});

describe("D1 Phase 2: Round 3 Tier-5 regression suite (Gap 1, Gap 2)", () => {
 test("Gap 1: unitMatchesDirective uses boundary-aware command matching (ls/go/rg never match inside Also/Good/Target)", () => {
  const cases = [
   {
    name: "gap1-ls",
    stepName: "list-dir",
    cmd: "ls",
    body: "List directory.",
    prose: "1. Also run `git commit`.",
    secondName: "git-commit",
   },
   {
    name: "gap1-go",
    stepName: "go-step",
    cmd: "go",
    body: "Run go.",
    prose: "1. Good practice: run `git push`.",
    secondName: "git-push",
   },
   {
    name: "gap1-rg",
    stepName: "rg-step",
    cmd: "rg",
    body: "Search with rg.",
    prose: "1. Target `bun test`.",
    secondName: "bun-test",
   },
  ];
  for (const tc of cases) {
   const skill = [
    "---",
    `name: ${tc.name}`,
    `description: ${tc.name}.`,
    "---",
    "",
    `<!-- reflex:step name=${tc.stepName} command="${tc.cmd}" body="${tc.body}" -->`,
    tc.prose,
    "",
   ].join("\r\n");
   const res = compileSkill(skill, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.ir.steps.map((s) => s.name)).toEqual([tc.stepName, tc.secondName]);
   expect(res.ir.steps[0]?.cites).toEqual([6]);
   expect(res.ir.steps[1]?.cites).toEqual([7]);
  }

  // Positive boundary matches still claim matching lines
  const pos = [
   "---",
   "name: gap1-pos",
   "description: Positive match.",
   "---",
   "",
   '<!-- reflex:step name=list-dir command="ls ." body="List cwd." -->',
   "1. Run `ls .` now.",
   "",
  ].join("\n");
  const posRes = compileSkill(pos, "SKILL.md");
  expect(posRes.report.admitted).toBe(true);
  expect(posRes.ir.steps).toHaveLength(1);
  expect(posRes.ir.steps[0]?.cites).toEqual([6, 7]);
 });

 test("Gap 2: standalone reflex:step with body= does not swallow unrelated unobservable prose step", () => {
  for (const eol of ["\n", "\r\n"] as const) {
   const skill = [
    "---",
    "name: gap2-unobservable",
    "description: Standalone body directive above prose step.",
    "---",
    "",
    '<!-- reflex:step name=run-tests command="bun test" body="Run unit tests." -->',
    "1. Verify the changelog mentions the release date manually.",
    "2. Run `git commit`.",
    "",
   ].join(eol);
   const res = compileSkill(skill, "SKILL.md");
   expect(res.report.admitted).toBe(true);
   expect(res.ir.steps.map((s) => s.name)).toEqual(["run-tests", "git-commit"]);
   expect(res.ir.steps[0]?.cites).toEqual([6]);
   expect(res.ir.steps[1]?.cites).toEqual([8]);
   expect(res.report.diagnostics.unobservableSteps).toHaveLength(1);
   expect(res.report.diagnostics.unobservableSteps[0]).toMatchObject({
    line: 7,
    text: "1. Verify the changelog mentions the release date manually.",
   });
   expect(res.report.diagnostics.coveragePct).toBe(67);
  }

  // Standalone tool/path directive with body= still annotates its immediately-following non-CLI prose step
  const toolAnnotated = [
   "---",
   "name: gap2-tool-annotated",
   "description: Tool/path directive annotating prose step.",
   "---",
   "",
   '<!-- reflex:step name=fix-errors tool="edit|write|ast_edit" path="^(?:src|test|scripts)/" body="Apply focused edits." -->',
   "1. Apply focused fixes for the compiler errors.",
   "",
  ].join("\n");
  const toolRes = compileSkill(toolAnnotated, "SKILL.md");
  expect(toolRes.report.admitted).toBe(true);
  expect(toolRes.ir.steps[0]?.cites).toEqual([6, 7]);
  expect(toolRes.report.diagnostics.unobservableSteps).toEqual([]);
  expect(toolRes.report.diagnostics.coveragePct).toBe(100);
 });
});

describe("D1 Phase 2: Round 4 Tier-5 regression suite (Bug 1, Bug 2)", () => {
 async function withCompiledPack(files: Record<string, string>, packId: string, fn: (ctx: {
  runOmp: () => Promise<{ host: ReturnType<typeof makePi>; rt: () => ReturnType<typeof createFlowRuntime> }>;
  cc: (event: string, extra?: Record<string, unknown>, session?: string) => Promise<{ output: HookOutput | undefined; projection: HookProjection | undefined }>;
 }) => Promise<void>) {
  const home = makeTemp(`r4-home-${packId}`);
  const root = makeTemp(`r4-root-${packId}`);
  mkdirSync(join(root, ".reflex"), { recursive: true });
  const packDir = join(home, "packs", packId);
  mkdirSync(packDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
   writeFileSync(join(packDir, name), content, "utf8");
  }
  const prevHome = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
  try {
   const runOmp = async () => {
    const host = makePi(root);
    let rt!: ReturnType<typeof createFlowRuntime>;
    createReflexExtension({ observe: (_s, f) => { rt = f; } })(host.pi);
    await host.emit("session_start", {});
    return { host, rt: () => rt };
   };
   const cc = async (event: string, extra: Record<string, unknown> = {}, session = `cc-${packId}`) => {
    let projection: HookProjection | undefined;
    const output = await runHook(
     event,
     JSON.stringify({ session_id: session, cwd: root, hook_event_name: event, transcript_path: "/dev/null", ...extra }),
     { home, git: () => undefined, observe: (p) => { projection = p; } },
    );
    return { output, projection };
   };
   await fn({ runOmp, cc });
  } finally {
   if (prevHome === undefined) delete process.env.REFLEX_HOME;
   else process.env.REFLEX_HOME = prevHome;
  }
 }

 test("Bug 1: ownCmdSource enforces requires (-a, fix:) across OMP and CC even when command includes requires", async () => {
  const cases = [
   {
    id: "tag-req",
    skill: [
     "---",
     "name: tag-req",
     "description: Tag release.",
     "---",
     "",
     '<!-- reflex:step name=tag command="git tag -a v1" requires="-a" idempotent=false body="Create annotated tag git tag -a v1." -->',
     "",
    ].join("\r\n"),
    badCmd: "git tag v1",
    goodCmd: "git tag -a v1",
    stepKey: "s1-tag",
   },
   {
    id: "commit-req",
    skill: [
     "---",
     "name: commit-req",
     "description: Conventional commit.",
     "---",
     "",
     `<!-- reflex:step name=commit command="git commit -m 'fix: issue'" requires="fix:" idempotent=false body="Commit with git commit -m 'fix: issue'." -->`,
     "",
    ].join("\n"),
    badCmd: "git commit -m 'feat: other'",
    goodCmd: "git commit -m 'fix: issue'",
    stepKey: "s1-commit",
   },
  ];

  for (const tc of cases) {
   const res = compileSkill(tc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);

   await withCompiledPack(res.files, tc.id, async ({ runOmp, cc }) => {
    // OMP host check
    const omp = await runOmp();
    await omp.host.emit("before_agent_start", { prompt: tc.id });
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);

    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: tc.badCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "t1", input: { command: tc.badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);

    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "t2", input: { command: tc.goodCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "t2", input: { command: tc.goodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(omp.rt().activeFlows()).toEqual([]);

    // Claude Code host check
    const p = await cc("UserPromptSubmit", { prompt: tc.id });
    expect(p.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);

    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.badCmd }, tool_use_id: "c1" });
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.badCmd }, tool_response: "ok", tool_use_id: "c1" });
    const badBatch = await cc("PostToolBatch", {});
    expect(badBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);

    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_use_id: "c2" });
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_response: "ok", tool_use_id: "c2" });
    const goodBatch = await cc("PostToolBatch", {});
    expect(goodBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);
   });
  }
 });

 test("Bug 2: strict director emits block-strict-<cmd>.md when ir.blocks has unless, action=ask, when, enabled=false, or narrower flags, and blocks (git push --dry-run) during #run-prep across OMP & CC", async () => {
  // 2a: unless-qualified rule (`Never run git push unless --dry-run`) + finalStep `git push --dry-run` -> admitted + shadowSafety + cross-host enforcement
  const dirUnlessDryRun = [
   "---",
   "name: dir-unless-dry",
   "description: Strict director with unless-qualified guard.",
   "---",
   "",
   "<!-- reflex:profile posture=strict director=true -->",
   "1. Run `bun test`.",
   "2. Run `git push --dry-run`.",
   "",
   "Never run `git push` unless `--dry-run`.",
   "",
  ].join("\n");
  const resDry = compileSkill(dirUnlessDryRun, "SKILL.md", { state: "active" });
  expect(resDry.report.admitted).toBe(true);
  expect(resDry.report.problems).toEqual([]);
  expect(resDry.report.shadowSafety?.passed).toBe(true);
  expect(resDry.report.shadowSafety?.pass2Done).toBe(true);
  expect(Object.keys(resDry.files)).toContain("block-strict-git-push.md");
  expect(resDry.files["block-strict-git-push.md"]).toContain("when: flow:pack/dir-unless-dry#run-prep");
  const dryFlows = Object.entries(resDry.files)
   .filter(([, c]) => isFlowFile(c))
   .map(([f, c]) => {
    const p = inspectFlow(c, f, "pack", true);
    if ("message" in p) throw new Error(p.message);
    return p.flow;
   });
  expect([...checkFlowInventory(dryFlows).values()].flatMap((v) => v.errors)).toEqual([]);

  await withCompiledPack(resDry.files, "dir-unless-dry", async ({ runOmp, cc }) => {
   // OMP: blocked while #run-prep is active, allowed once #run-prep finishes
   const omp = await runOmp();
   await omp.host.emit("before_agent_start", { prompt: "dir-unless-dry" });
   expect(omp.rt().activeFlows()).toEqual([
    { key: "pack/dir-unless-dry", step: "run-prep" },
    { key: "pack/dir-unless-dry-child", step: "s1-bun-test" },
   ]);
   const ompEarly = await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "o1", input: { command: "(git push --dry-run)" } });
   expect(ompEarly).toMatchObject({ block: true });
   expect((ompEarly as { reason: string }).reason).toContain("block-strict-git-push");

   expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "o2", input: { command: "bun test" } })).toBeUndefined();
   await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "o2", input: { command: "bun test" }, content: [{ type: "text", text: "ok" }], isError: false });
   await omp.host.emit("turn_end", {});
   expect(omp.rt().activeFlows()).toEqual([{ key: "pack/dir-unless-dry", step: "s1-git-push" }]);

   expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "o3", input: { command: "git push --dry-run" } })).toBeUndefined();
   await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "o3", input: { command: "git push --dry-run" }, content: [{ type: "text", text: "ok" }], isError: false });
   await omp.host.emit("turn_end", {});
   expect(omp.rt().activeFlows()).toEqual([]);

   // CC: blocked while #run-prep is active, allowed once #run-prep finishes
   const ccStart = await cc("UserPromptSubmit", { prompt: "dir-unless-dry" });
   const startSnap = ccStart.projection?.snapshots.find((s) => s.key === "pack/dir-unless-dry");
   expect(startSnap?.run.active).toBe(true);
   expect(startSnap?.stack?.frames.some((f) => f.key === "pack/dir-unless-dry-child" && f.run.active)).toBe(true);

   const ccEarly = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: "(git push --dry-run)" }, tool_use_id: "c1" });
   expect((ccEarly.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
   expect(String((ccEarly.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecisionReason)).toContain("block-strict-git-push");

   await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: "bun test" }, tool_use_id: "c2" });
   await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: "bun test" }, tool_response: "ok", tool_use_id: "c2" });
   const ccMid = await cc("PostToolBatch", {});
   const midSnap = ccMid.projection?.snapshots.find((s) => s.key === "pack/dir-unless-dry");
   expect(midSnap?.run.active).toBe(true);
   expect(midSnap?.stack?.frames.some((f) => f.key === "pack/dir-unless-dry-child")).toBe(false);
   expect(midSnap?.stack?.frames.at(-1)?.run.injected).toBe("s1-git-push");

   const ccPush = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: "git push --dry-run" }, tool_use_id: "c3" });
   expect(ccPush.output).toBeUndefined();
   await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: "git push --dry-run" }, tool_response: "ok", tool_use_id: "c3" });
   const ccEnd = await cc("PostToolBatch", {});
   expect(ccEnd.projection?.snapshots.find((s) => s.key === "pack/dir-unless-dry")?.run.active).toBe(false);
  });

  // 2b: finalStep `git push` + `Never run git push unless --dry-run.` also emits `block-strict-git-push.md` and blocks `(git push --dry-run)` during `#run-prep`
  const dirUnlessExact = dirUnlessDryRun.replace("2. Run `git push --dry-run`.", "2. Run `git push`.").replace("dir-unless-dry", "dir-unless-exact");
  const resExact = compileSkill(dirUnlessExact, "SKILL.md", { state: "active", skipShadowSafety: true });
  expect(resExact.report.admitted).toBe(true);
  expect(Object.keys(resExact.files)).toContain("block-strict-git-push.md");
  await withCompiledPack(resExact.files, "dir-unless-exact", async ({ runOmp, cc }) => {
   const omp = await runOmp();
   await omp.host.emit("before_agent_start", { prompt: "dir-unless-exact" });
   const ompEarly = await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "e1", input: { command: "(git push --dry-run)" } });
   expect(ompEarly).toMatchObject({ block: true });

   await cc("UserPromptSubmit", { prompt: "dir-unless-exact" });
   const ccEarly = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: "(git push --dry-run)" }, tool_use_id: "ce1" });
   expect((ccEarly.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
  });

  // 2c: action=ask, when-scoped, narrower-flag (git push --force), and enabled=false all emit `block-strict-git-push.md`
  const askSkill = [
   "---",
   "name: dir-ask",
   "description: Strict director with ask guard.",
   "---",
   "",
   "<!-- reflex:profile posture=strict director=true -->",
   '<!-- reflex:guard command="git push" action=ask body="Confirm git push." -->',
   "1. Run `bun test`.",
   "2. Run `git push`.",
   "",
  ].join("\n");
  const askRes = compileSkill(askSkill, "SKILL.md", { state: "active", skipShadowSafety: true });
  expect(askRes.report.admitted).toBe(true);
  expect(Object.keys(askRes.files)).toContain("block-strict-git-push.md");

  const whenSkill = [
   "---",
   "name: dir-when",
   "description: Strict director with when guard.",
   "---",
   "",
   "<!-- reflex:profile posture=strict director=true -->",
   '<!-- reflex:guard command="git push" when="flow:pack/dir-when#s1-git-push" body="Confirm git push." -->',
   "1. Run `bun test`.",
   "2. Run `git push`.",
   "",
  ].join("\n");
  const whenRes = compileSkill(whenSkill, "SKILL.md", { state: "active", skipShadowSafety: true });
  expect(whenRes.report.admitted).toBe(true);
  expect(Object.keys(whenRes.files)).toContain("block-strict-git-push.md");

  const forceSkill = [
   "---",
   "name: dir-force",
   "description: Strict director with narrower flag block.",
   "---",
   "",
   "<!-- reflex:profile posture=strict director=true -->",
   "1. Run `bun test`.",
   "2. Run `git push`.",
   "",
   "Never run `git push --force`.",
   "",
  ].join("\n");
  const forceRes = compileSkill(forceSkill, "SKILL.md", { state: "active" });
  expect(forceRes.report.admitted).toBe(true);
  expect(forceRes.report.shadowSafety?.passed).toBe(true);
  expect(Object.keys(forceRes.files)).toContain("block-strict-git-push.md");

  const disabledSkill = [
   "---",
   "name: dir-disabled",
   "description: Strict director with disabled block.",
   "---",
   "",
   "<!-- reflex:profile posture=strict director=true -->",
   "1. Run `bun test`.",
   "2. Run `git push`.",
   "Never run `git push`.",
   "",
  ].join("\n");
  const disabledIr = {
   trigger: ["dir-disabled"],
   profile: { posture: "strict" as const, factStrategy: "ok-fail" as const, freshness: "reentry" as const, subagent: "none" as const, director: true },
   steps: [
    { name: "bun-test", command: "bun test", idempotent: true, body: "Run bun test.", cites: [7] },
    { name: "git-push", command: "git push", idempotent: false, body: "Run git push.", cites: [8] },
   ],
   done: { body: "Done.", cites: [8] },
   blocks: [{ command: "git push", body: "Never run git push.", cites: [9], enabled: false }],
   moments: [],
   residual: [],
  };
  const disabledRes = compileSkill(disabledSkill, "SKILL.md", { mode: "ir", ir: disabledIr, state: "active" });
  expect(disabledRes.report.admitted).toBe(true);
  expect(disabledRes.report.shadowSafety?.passed).toBe(true);
  expect(Object.keys(disabledRes.files)).toContain("block-strict-git-push.md");

  // 2d: Negative control — an enabled unconditional block on `git push` suppresses redundant `block-strict-git-push.md`
  const uncondIr = {
   ...disabledIr,
   blocks: [{ command: "git push", body: "Never run git push.", cites: [9] }],
  };
  const uncondRes = compileSkill(disabledSkill, "SKILL.md", { mode: "ir", ir: uncondIr, state: "active", skipShadowSafety: true });
  expect(uncondRes.report.admitted).toBe(true);
  expect(Object.keys(uncondRes.files)).toContain("block-01-git-push.md");
  expect(Object.keys(uncondRes.files)).not.toContain("block-strict-git-push.md");
 });

 test("Round 5: overlapping multi-word requires ('tag -a', 'git tag -a') and existing requires (-a, fix:, --test-reporter=tap, --force, a,b) pass across OMP & CC", async () => {
  const cases = [
   {
    id: "overlap-tag-a",
    skill: [
     "---",
     "name: overlap-tag-a",
     "description: Annotated tag release.",
     "---",
     "",
     '<!-- reflex:step name=tag command="git tag -a v2" requires="tag -a" idempotent=false body="Create annotated tag git tag -a v2." -->',
     "",
    ].join("\n"),
    badCmds: ["git tag v2", "echo tag -a && git tag v2", "git tag v2 && echo tag -a"],
    goodCmd: "git tag -a v2",
    compoundGoodCmd: "git status && git tag -a v2",
    stepKey: "s1-tag",
   },
   {
    id: "overlap-git-tag-a",
    skill: [
     "---",
     "name: overlap-git-tag-a",
     "description: Annotated tag release full overlap.",
     "---",
     "",
     '<!-- reflex:step name=tag command="git tag -a v2" requires="git tag -a" idempotent=false body="Create annotated tag git tag -a v2." -->',
     "",
    ].join("\r\n"),
    badCmds: ["git tag v2", "echo git tag -a && git tag v2", "git tag v2 && echo git tag -a"],
    goodCmd: "git tag -a v2",
    compoundGoodCmd: "git status && git tag -a v2",
    stepKey: "s1-tag",
   },
   {
    id: "req-tap",
    skill: [
     "---",
     "name: req-tap",
     "description: Run TAP test suite.",
     "---",
     "",
     '<!-- reflex:step name=tap command="node --test --test-reporter=tap test/a.test.js" requires="--test-reporter=tap" idempotent=true body="Run node --test --test-reporter=tap test/a.test.js." -->',
     "",
    ].join("\n"),
    badCmds: ["node --test test/a.test.js"],
    goodCmd: "node --test --test-reporter=tap test/a.test.js",
    stepKey: "s1-tap",
   },
   {
    id: "req-force",
    skill: [
     "---",
     "name: req-force",
     "description: Force push.",
     "---",
     "",
     '<!-- reflex:step name=push command="git push --force" requires="--force" idempotent=false body="Push with git push --force." -->',
     "",
    ].join("\n"),
    badCmds: ["git push --force-with-lease"],
    goodCmd: "git push --force",
    stepKey: "s1-push",
   },
   {
    id: "req-comma",
    skill: [
     "---",
     "name: req-comma",
     "description: Echo comma literal.",
     "---",
     "",
     '<!-- reflex:step name=echo command="echo a,b" requires="a,b" idempotent=true body="Run echo a,b." -->',
     "",
    ].join("\n"),
    badCmds: ["echo a"],
    goodCmd: "echo a,b",
    stepKey: "s1-echo",
   },
  ];

  for (const tc of cases) {
   const res = compileSkill(tc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);

   const flowFile = Object.entries(res.files).find(([, c]) => isFlowFile(c))!;
   const parsedFlow = inspectFlow(flowFile[1], flowFile[0], "pack", true);
   if ("message" in parsedFlow) throw new Error(parsedFlow.message);
   expect(parsedFlow.check.errors).toEqual([]);
   const step = parsedFlow.flow.steps.find((s) => s.name === tc.stepKey)!;
   for (const m of step.ok[0]!.when) {
    expect(m.source.length).toBeLessThanOrEqual(300);
   }

   await withCompiledPack(res.files, tc.id, async ({ runOmp, cc }) => {
    // OMP: reject non-matching commands, accept goodCmd
    const omp = await runOmp();
    await omp.host.emit("before_agent_start", { prompt: tc.id });
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);

    for (let idx = 0; idx < tc.badCmds.length; idx++) {
     const badCmd = tc.badCmds[idx]!;
     const callId = `bad-${idx}`;
     expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: callId, input: { command: badCmd } })).toBeUndefined();
     await omp.host.emit("tool_result", { toolName: "bash", toolCallId: callId, input: { command: badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
     await omp.host.emit("turn_end", {});
     expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);
    }

    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "good", input: { command: tc.goodCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "good", input: { command: tc.goodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(omp.rt().activeFlows()).toEqual([]);

    if (tc.compoundGoodCmd) {
     const omp2 = await runOmp();
     await omp2.host.emit("before_agent_start", { prompt: tc.id });
     expect(await omp2.host.emit("tool_call", { toolName: "bash", toolCallId: "comp", input: { command: tc.compoundGoodCmd } })).toBeUndefined();
     await omp2.host.emit("tool_result", { toolName: "bash", toolCallId: "comp", input: { command: tc.compoundGoodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
     await omp2.host.emit("turn_end", {});
     expect(omp2.rt().activeFlows()).toEqual([]);
    }

    // CC: reject non-matching commands, accept goodCmd
    const p = await cc("UserPromptSubmit", { prompt: tc.id }, `cc-${tc.id}-1`);
    expect(p.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);

    for (let idx = 0; idx < tc.badCmds.length; idx++) {
     const badCmd = tc.badCmds[idx]!;
     const callId = `cc-bad-${idx}`;
     await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_use_id: callId }, `cc-${tc.id}-1`);
     await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_response: "ok", tool_use_id: callId }, `cc-${tc.id}-1`);
     const badBatch = await cc("PostToolBatch", {}, `cc-${tc.id}-1`);
     expect(badBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);
    }

    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_use_id: "cc-good" }, `cc-${tc.id}-1`);
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_response: "ok", tool_use_id: "cc-good" }, `cc-${tc.id}-1`);
    const goodBatch = await cc("PostToolBatch", {}, `cc-${tc.id}-1`);
    expect(goodBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);

    if (tc.compoundGoodCmd) {
     await cc("UserPromptSubmit", { prompt: tc.id }, `cc-${tc.id}-2`);
     await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.compoundGoodCmd }, tool_use_id: "cc-comp" }, `cc-${tc.id}-2`);
     await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.compoundGoodCmd }, tool_response: "ok", tool_use_id: "cc-comp" }, `cc-${tc.id}-2`);
     const compBatch = await cc("PostToolBatch", {}, `cc-${tc.id}-2`);
     expect(compBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);
    }
   });
  }
 });

 test("Round 6: overlapping b.unless guards, pipe segWild, multi-segment requires, and invokes flag isolation pass across OMP & CC", async () => {
  // 1. Overlapping b.unless guards across OMP & CC
  const guardCases = [
   {
    id: "r6-guard-tag-sub",
    skill: [
     "---",
     "name: r6-guard-tag-sub",
     "description: Require annotated tags.",
     "---",
     "",
     '<!-- reflex:guard command="git tag" unless="tag -a" body="Never create lightweight tag; use git tag -a." -->',
     '<!-- reflex:step name=test command="bun test" idempotent=true body="Run bun test." -->',
     "",
    ].join("\n"),
    allowCmds: ["git tag -a v2", "git status && git tag -a v2"],
    blockCmds: ["git tag v2", "echo tag -a && git tag v2", "git tag v2 && echo tag -a"],
   },
   {
    id: "r6-guard-tag-full",
    skill: [
     "---",
     "name: r6-guard-tag-full",
     "description: Require annotated tags with matching step.",
     "---",
     "",
     '<!-- reflex:guard command="git tag" unless="git tag -a" body="Never create lightweight tag; use git tag -a." -->',
     '<!-- reflex:step name=tag command="git tag -a v2" requires="git tag -a" idempotent=false body="Run git tag -a v2." -->',
     "",
    ].join("\r\n"),
    allowCmds: ["git tag -a v2"],
    blockCmds: ["git tag v2", "echo git tag -a && git tag v2", "git tag v2 && echo git tag -a"],
   },
   {
    id: "r6-guard-push-prose",
    skill: [
     "---",
     "name: r6-guard-push-prose",
     "description: Safe force push.",
     "---",
     "",
     "1. Run `bun test`.",
     "Never run `git push` unless `git push --force-with-lease`.",
     "",
    ].join("\n"),
    allowCmds: ["git push --force-with-lease"],
    blockCmds: ["git push --force", "git push", "echo git push --force-with-lease && git push", "git push && echo git push --force-with-lease"],
   },
  ];

  for (const gc of guardCases) {
   const res = compileSkill(gc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);

   await withCompiledPack(res.files, gc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    for (let idx = 0; idx < gc.allowCmds.length; idx++) {
     const cmd = gc.allowCmds[idx]!;
     const out = await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `allow-${idx}`, input: { command: cmd } });
     expect(out).toBeUndefined();
    }
    for (let idx = 0; idx < gc.blockCmds.length; idx++) {
     const cmd = gc.blockCmds[idx]!;
     const out = (await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `blk-${idx}`, input: { command: cmd } })) as { block?: boolean } | undefined;
     expect(out?.block).toBe(true);
    }

    for (let idx = 0; idx < gc.allowCmds.length; idx++) {
     const cmd = gc.allowCmds[idx]!;
     const resAllow = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-allow-${idx}` }, `cc-${gc.id}`);
     const dec = (resAllow.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision;
     expect(dec).not.toBe("deny");
    }
    for (let idx = 0; idx < gc.blockCmds.length; idx++) {
     const cmd = gc.blockCmds[idx]!;
     const resBlock = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-blk-${idx}` }, `cc-${gc.id}`);
     const dec = (resBlock.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision;
     expect(dec).toBe("deny");
    }
   });
  }

  // 2. Pipe segWild, multi-segment command + cross-segment requires, and invokes long-flag isolation across OMP & CC
  const stepCases = [
   {
    id: "r6-pipe-bounded",
    skill: '---\nname: r6-pipe-bounded\ndescription: Pipe bounded.\n---\n\n<!-- reflex:step name=pipe command="echo a | cat" requires="a | cat" idempotent=true body="Run echo a | cat." -->\n',
    stepKey: "s1-pipe",
    badCmds: ['echo a && printf "a | cat"', 'echo a; printf "a | cat"', 'echo a || printf "a | cat"', "echo a"],
    goodCmd: "echo a | cat",
   },
   {
    id: "r6-diff-rg",
    skill: '---\nname: r6-diff-rg\ndescription: Diff grep.\n---\n\n<!-- reflex:step name=diff-rg command="git diff main | rg TODO" requires="rg TODO" idempotent=true body="Run git diff main | rg TODO." -->\n',
    stepKey: "s1-diff-rg",
    badCmds: ["git diff main", "git diff main && rg TODO", "echo rg TODO && git diff main"],
    goodCmd: "git diff main | rg TODO",
   },
   {
    id: "r6-echo-cat",
    skill: '---\nname: r6-echo-cat\ndescription: Echo cat.\n---\n\n<!-- reflex:step name=echo-cat command="echo a | cat" requires="cat" idempotent=true body="Run echo a | cat." -->\n',
    stepKey: "s1-echo-cat",
    badCmds: ["echo a", "echo a && cat", "echo cat && echo a"],
    goodCmd: "echo a | cat",
   },
   {
    id: "r6-test-tag",
    skill: '---\nname: r6-test-tag\ndescription: Test then tag.\n---\n\n<!-- reflex:step name=test-tag command="bun test && git tag -a v2" requires="bun test" idempotent=false body="Run bun test && git tag -a v2." -->\n',
    stepKey: "s1-test-tag",
    badCmds: ["git tag -a v2", "bun test", "echo bun test; git tag -a v2", "echo bun test && git tag -a v2"],
    goodCmd: "bun test && git tag -a v2",
   },
   {
    id: "r6-prep-tag",
    skill: '---\nname: r6-prep-tag\ndescription: Prep then tag.\n---\n\n<!-- reflex:step name=prep-tag command="echo prep && git tag -a v2" requires="echo prep" idempotent=false body="Run echo prep && git tag -a v2." -->\n',
    stepKey: "s1-prep-tag",
    badCmds: ["git tag -a v2", "echo prep", "echo prep; git tag -a v2"],
    goodCmd: "echo prep && git tag -a v2",
   },
   {
    id: "r6-invokes-draft",
    skill: '---\nname: r6-invokes-draft\ndescription: Draft PR.\n---\n\n<!-- reflex:step name=pr command="gh pr create --draft --base main" requires="--draft" idempotent=false body="Open draft PR with gh pr create --draft --base main." -->\n',
    stepKey: "s1-pr",
    badCmds: ["gh pr create --base main", "gh pr create --base main && echo --draft", "gh pr create --base main; echo --draft"],
    goodCmd: "gh pr create --draft --base main",
   },
  ];

  for (const tc of stepCases) {
   const res = compileSkill(tc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   expect(res.report.shadowSafety?.pass2Done).toBe(true);

   const flowFile = Object.entries(res.files).find(([, c]) => isFlowFile(c))!;
   const parsedFlow = inspectFlow(flowFile[1], flowFile[0], "pack", true);
   if ("message" in parsedFlow) throw new Error(parsedFlow.message);
   expect(parsedFlow.check.errors).toEqual([]);
   const step = parsedFlow.flow.steps.find((s) => s.name === tc.stepKey)!;
   for (const m of step.ok[0]!.when) expect(m.source.length).toBeLessThanOrEqual(300);

   await withCompiledPack(res.files, tc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    await omp.host.emit("before_agent_start", { prompt: tc.id });
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);

    for (let idx = 0; idx < tc.badCmds.length; idx++) {
     const badCmd = tc.badCmds[idx]!;
     const callId = `bad-${idx}`;
     await omp.host.emit("tool_call", { toolName: "bash", toolCallId: callId, input: { command: badCmd } });
     await omp.host.emit("tool_result", { toolName: "bash", toolCallId: callId, input: { command: badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
     await omp.host.emit("turn_end", {});
     expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);
    }

    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "good", input: { command: tc.goodCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "good", input: { command: tc.goodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(omp.rt().activeFlows()).toEqual([]);

    const p = await cc("UserPromptSubmit", { prompt: tc.id }, `cc-${tc.id}-1`);
    expect(p.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);

    for (let idx = 0; idx < tc.badCmds.length; idx++) {
     const badCmd = tc.badCmds[idx]!;
     const callId = `cc-bad-${idx}`;
     await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_use_id: callId }, `cc-${tc.id}-1`);
     await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_response: "ok", tool_use_id: callId }, `cc-${tc.id}-1`);
     const badBatch = await cc("PostToolBatch", {}, `cc-${tc.id}-1`);
     expect(badBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);
    }

    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_use_id: "cc-good" }, `cc-${tc.id}-1`);
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_response: "ok", tool_use_id: "cc-good" }, `cc-${tc.id}-1`);
    const goodBatch = await cc("PostToolBatch", {}, `cc-${tc.id}-1`);
    expect(goodBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);
   });
  }
 });

 test("Round 7 (Bugs 1-3): ReDoS/JSC scale immunity, || vs single-pipe isolation, and quoted separators pass across OMP & CC", async () => {
  // 1. Bug 1: long pipe/paren prefix & tail scale tests across OMP & CC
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
  await withCompiledPack(gpRes.files, "r7-guard-pipe", async ({ runOmp, cc }) => {
   const omp = await runOmp();
   const blockInputs = [
    "x | ".repeat(4500) + "git push --force",
    "git push --force" + " | x".repeat(4500),
    "(".repeat(4500) + "git push --force",
   ];
   for (let i = 0; i < blockInputs.length; i++) {
    const cmd = blockInputs[i]!;
    const t0 = performance.now();
    const out = (await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-r7-blk-${i}`, input: { command: cmd } })) as { block?: boolean } | undefined;
    expect(out?.block).toBe(true);
    expect(performance.now() - t0).toBeLessThan(100);

    const t1 = performance.now();
    const res = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-r7-blk-${i}` }, `cc-r7-gp`);
    const dec = (res.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision;
    expect(dec).toBe("deny");
    expect(performance.now() - t1).toBeLessThan(200);
   }
  });

  const stepPipeSkill = [
   "---",
   "name: r7-step-pipe",
   "description: Pipe step scale.",
   "---",
   "",
   '<!-- reflex:step name=pipe command="echo a | cat" requires="a | cat" idempotent=true body="Run echo a | cat." -->',
   "",
  ].join("\n");
  const spRes = compileSkill(stepPipeSkill, "SKILL.md", { state: "active" });
  expect(spRes.report.admitted).toBe(true);
  await withCompiledPack(spRes.files, "r7-step-pipe", async ({ runOmp, cc }) => {
   const longGood = "x | ".repeat(4500) + "echo a | cat";
   const omp = await runOmp();
   await omp.host.emit("before_agent_start", { prompt: "r7-step-pipe" });
   expect(omp.rt().activeFlows()).toEqual([{ key: "pack/r7-step-pipe", step: "s1-pipe" }]);
   const t0 = performance.now();
   expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-r7-good", input: { command: longGood } })).toBeUndefined();
   await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "omp-r7-good", input: { command: longGood }, content: [{ type: "text", text: "ok" }], isError: false });
   await omp.host.emit("turn_end", {});
   expect(performance.now() - t0).toBeLessThan(100);
   expect(omp.rt().activeFlows()).toEqual([]);

   await cc("UserPromptSubmit", { prompt: "r7-step-pipe" }, "cc-r7-sp");
   const t1 = performance.now();
   await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: longGood }, tool_use_id: "cc-r7-good" }, "cc-r7-sp");
   await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: longGood }, tool_response: "ok", tool_use_id: "cc-r7-good" }, "cc-r7-sp");
   const batch = await cc("PostToolBatch", {}, "cc-r7-sp");
   expect(performance.now() - t1).toBeLessThan(200);
   expect(batch.projection?.snapshots.find((s) => s.key === "pack/r7-step-pipe")?.run.active).toBe(false);
  });

  // 2. Bug 2: || vs single-pipe guard across OMP & CC
  const orSkill = [
   "---",
   "name: r7-guard-or",
   "description: Guard with || unless.",
   "---",
   "",
   '<!-- reflex:guard command="git push" unless="foo || bar" body="Require foo || bar." -->',
   '<!-- reflex:step name=test command="bun test" idempotent=true body="Run bun test." -->',
   "",
  ].join("\n");
  const orRes = compileSkill(orSkill, "SKILL.md", { state: "active" });
  expect(orRes.report.admitted).toBe(true);
  await withCompiledPack(orRes.files, "r7-guard-or", async ({ runOmp, cc }) => {
   const omp = await runOmp();
   const allowCmds = ["git push || foo || bar", "git push --force || foo || bar"];
   const blockCmds = ["git push | echo 'foo || bar'", "echo 'foo || bar' && git push", "git push --force"];
   for (let i = 0; i < allowCmds.length; i++) {
    const cmd = allowCmds[i]!;
    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-or-a-${i}`, input: { command: cmd } })).toBeUndefined();
    const res = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-or-a-${i}` }, "cc-r7-or");
    expect((res.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).not.toBe("deny");
   }
   for (let i = 0; i < blockCmds.length; i++) {
    const cmd = blockCmds[i]!;
    const out = (await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-or-b-${i}`, input: { command: cmd } })) as { block?: boolean } | undefined;
    expect(out?.block).toBe(true);
    const res = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-or-b-${i}` }, "cc-r7-or");
    expect((res.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
   }
  });

  // 3. Bug 3: quoted separators across OMP & CC
  const quotedStepCases = [
   {
    id: "r7-q-rg-single",
    skill: `---\nname: r7-q-rg-single\ndescription: rg quoted.\n---\n\n<!-- reflex:step name=rg command='rg "foo|bar" src' idempotent=true body='Run rg "foo|bar" src.' -->\n`,
    stepKey: "s1-rg",
    badCmds: ['rg "foo" src', 'rg "bar" src'],
    goodCmd: 'rg "foo|bar" src',
   },
   {
    id: "r7-q-rg-wc",
    skill: `---\nname: r7-q-rg-wc\ndescription: rg quoted pipe.\n---\n\n<!-- reflex:step name=rg command='rg "a|b" src | wc -l' requires="wc -l" idempotent=true body='Run rg "a|b" src | wc -l.' -->\n`,
    stepKey: "s1-rg",
    badCmds: ['rg "a" src | wc -l', 'rg "a|b" src && wc -l'],
    goodCmd: 'rg "a|b" src | wc -l',
   },
   {
    id: "r7-q-jq-head",
    skill: `---\nname: r7-q-jq-head\ndescription: jq quoted pipe.\n---\n\n<!-- reflex:step name=jq command="jq '.foo | .bar' data.json | head" idempotent=true body="Run jq '.foo | .bar' data.json | head." -->\n`,
    stepKey: "s1-jq",
    badCmds: ["jq '.foo' data.json | head", "jq '.foo | .bar' data.json"],
    goodCmd: "jq '.foo | .bar' data.json | head",
   },
   {
    id: "r7-q-echo-and-cat",
    skill: `---\nname: r7-q-echo-and-cat\ndescription: echo quoted &&.\n---\n\n<!-- reflex:step name=echo command='echo "a && b" | cat' requires="cat" idempotent=true body='Run echo "a && b" | cat.' -->\n`,
    stepKey: "s1-echo",
    badCmds: ['echo "a" | cat', 'echo "a && b" && cat'],
    goodCmd: 'echo "a && b" | cat',
   },
   {
    id: "r7-q-echo-semi",
    skill: `---\nname: r7-q-echo-semi\ndescription: echo quoted ;.\n---\n\n<!-- reflex:step name=semi command="echo 'a;b' && echo c" requires="echo c" idempotent=true body="Run echo 'a;b' && echo c." -->\n`,
    stepKey: "s1-semi",
    badCmds: ["echo 'a' && echo c", "echo 'a;b' | echo c"],
    goodCmd: "echo 'a;b' && echo c",
   },
   {
    id: "r7-q-grep-done",
    skill: `---\nname: r7-q-grep-done\ndescription: grep quoted &&.\n---\n\n<!-- reflex:step name=grep command='grep -E "err|warn" log.txt && echo done' idempotent=true body='Run grep -E "err|warn" log.txt && echo done.' -->\n`,
    stepKey: "s1-grep",
    badCmds: ['grep -E "err|warn" log.txt', 'grep -E "err|warn" log.txt | echo done'],
    goodCmd: 'grep -E "err|warn" log.txt && echo done',
   },
  ];
  for (const tc of quotedStepCases) {
   const res = compileSkill(tc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   await withCompiledPack(res.files, tc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    await omp.host.emit("before_agent_start", { prompt: tc.id });
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-q-bad-${i}`, input: { command: badCmd } });
     await omp.host.emit("tool_result", { toolName: "bash", toolCallId: `omp-q-bad-${i}`, input: { command: badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
     await omp.host.emit("turn_end", {});
     expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);
    }
    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-q-good", input: { command: tc.goodCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "omp-q-good", input: { command: tc.goodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(omp.rt().activeFlows()).toEqual([]);

    await cc("UserPromptSubmit", { prompt: tc.id }, `cc-${tc.id}`);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_use_id: `cc-q-bad-${i}` }, `cc-${tc.id}`);
     await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_response: "ok", tool_use_id: `cc-q-bad-${i}` }, `cc-${tc.id}`);
     const badBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
     expect(badBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);
    }
    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_use_id: "cc-q-good" }, `cc-${tc.id}`);
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_response: "ok", tool_use_id: "cc-q-good" }, `cc-${tc.id}`);
    const goodBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
    expect(goodBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);
   });
  }
 });

 test("Round 8: Last-Core Equivalence, quoted requires/unless, delimiter isolation, qflags <= 300, and PartB.5 pass across OMP & CC", async () => {
  // 1. Repeated-core scale immunity on b.unless across OMP & CC (n=500..4500)
  for (const gc of [
   {
    id: "r8-guard-pipe",
    unless: "a | b",
    block: [
     "git push | ".repeat(500) + "a | b ; git push --force",
     "git push|".repeat(500) + "a | b;git push",
     "git push | ".repeat(1800) + "a | b ; git push --force",
     "git push --force ; git push | a | b",
    ],
    allow: ["git push | ".repeat(1800) + "a | b"],
   },
   {
    id: "r8-guard-and",
    unless: "foo && bar",
    block: [
     "git push && ".repeat(500) + "foo && bar ; git push --force",
     "git push && echo 'a' ; git push --force",
     "git push & echo 'foo && bar'",
    ],
    allow: ["git push && foo && bar"],
   },
   {
    id: "r8-guard-combo",
    unless: "a && b; c",
    block: ["git push | echo a && b; c", "git push\necho a && b; c", "git push & echo a && b; c"],
    allow: ["git push && a && b; c"],
   },
   {
    id: "r8-guard-semi-pipe",
    unless: "a | b; c",
    block: ["git push || echo a | b; c", "git push & echo a | b; c", "git push\necho a | b; c"],
    allow: ["git push | a | b; c"],
   },
  ]) {
   const skill = `---\nname: ${gc.id}\ndescription: ${gc.id}.\n---\n\n<!-- reflex:guard command="git push" unless="${gc.unless}" body="Require ${gc.unless}." -->\n<!-- reflex:step name=test command="bun test" idempotent=true body="Run bun test." -->\n`;
   const res = compileSkill(skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   await withCompiledPack(res.files, gc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    for (let i = 0; i < gc.block.length; i++) {
     const cmd = gc.block[i]!;
     const t0 = performance.now();
     const out = (await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-${gc.id}-blk-${i}`, input: { command: cmd } })) as { block?: boolean } | undefined;
     expect(out?.block).toBe(true);
     expect(performance.now() - t0).toBeLessThan(100);

     const t1 = performance.now();
     const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-${gc.id}-blk-${i}` }, `cc-${gc.id}`);
     expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
     expect(performance.now() - t1).toBeLessThan(200);
    }
    for (let i = 0; i < gc.allow.length; i++) {
     const cmd = gc.allow[i]!;
     expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-${gc.id}-ok-${i}`, input: { command: cmd } })).toBeUndefined();
     const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-${gc.id}-ok-${i}` }, `cc-${gc.id}`);
     expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).not.toBe("deny");
    }
   });
  }

  // 2. Quoted separators in b.unless (git commit -m "fix: a | b" --signoff, ;, &, &&, and blocking quoted --signoff)
  const commitGuardSkill = `---\nname: r8-commit-q\ndescription: r8-commit-q.\n---\n\n<!-- reflex:guard command="git commit" unless="--signoff" body="Include --signoff." -->\n<!-- reflex:step name=test command="bun test" idempotent=true body="Run bun test." -->\n`;
  const cgRes = compileSkill(commitGuardSkill, "SKILL.md", { state: "active" });
  expect(cgRes.report.admitted).toBe(true);
  await withCompiledPack(cgRes.files, "r8-commit-q", async ({ runOmp, cc }) => {
   const omp = await runOmp();
   const allowCmds = [
    'git commit -m "fix: a | b" --signoff',
    'git commit -m "fix: a; b" --signoff',
    'git commit -m "fix: a & b" --signoff',
    "git commit -m 'fix: a && b' --signoff",
   ];
   const blockCmds = [
    'git commit -m "fix: a | b"',
    'git commit -m "--signoff"',
    "(git commit ".repeat(4500) + "--signoff ; git commit",
   ];
   for (let i = 0; i < allowCmds.length; i++) {
    const cmd = allowCmds[i]!;
    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-cg-a-${i}`, input: { command: cmd } })).toBeUndefined();
    const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-cg-a-${i}` }, "cc-r8-cg");
    expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).not.toBe("deny");
   }
   for (let i = 0; i < blockCmds.length; i++) {
    const cmd = blockCmds[i]!;
    const out = (await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-cg-b-${i}`, input: { command: cmd } })) as { block?: boolean } | undefined;
    expect(out?.block).toBe(true);
    const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-cg-b-${i}` }, "cc-r8-cg");
    expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
   }
  });

  // 3. Quoted requires, repeated-core step.ok scale, qflags <= 300, and PartB.5 across OMP & CC
  const stepHostCases = [
   {
    id: "r8-echo-scale",
    skill: `---\nname: r8-echo-scale\ndescription: r8-echo-scale.\n---\n\n<!-- reflex:step name=pipe command="echo a | cat" requires="a | cat" idempotent=true body="Run echo a | cat." -->\n`,
    stepKey: "s1-pipe",
    badCmds: ["echo a | ".repeat(500) + "echo a | x"],
    goodCmd: "echo a | ".repeat(2000) + "echo a | cat",
   },
   {
    id: "r8-rg-req",
    skill: `---\nname: r8-rg-req\ndescription: r8-rg-req.\n---\n\n<!-- reflex:step name=rg command='rg -n "foo|bar" src' requires="src" idempotent=true body='Run rg -n "foo|bar" src.' -->\n`,
    stepKey: "s1-rg",
    badCmds: ['rg -n "foo|bar" other ; echo src'],
    goodCmd: 'rg -n "foo|bar" src',
   },
   {
    id: "r8-grep-req",
    skill: `---\nname: r8-grep-req\ndescription: r8-grep-req.\n---\n\n<!-- reflex:step name=grep command='grep -E "err|warn" log.txt && echo done' requires="log.txt" idempotent=true body='Run grep -E "err|warn" log.txt && echo done.' -->\n`,
    stepKey: "s1-grep",
    badCmds: ['grep -E "err|warn" other && echo done ; echo log.txt'],
    goodCmd: 'grep -E "err|warn" log.txt && echo done',
   },
   {
    id: "r8-jq-req",
    skill: `---\nname: r8-jq-req\ndescription: r8-jq-req.\n---\n\n<!-- reflex:step name=jq command="jq -r '.foo | .bar' data.json" requires="data.json" idempotent=true body="Run jq -r '.foo | .bar' data.json." -->\n`,
    stepKey: "s1-jq",
    badCmds: ["jq -r '.foo | .bar' other ; echo data.json"],
    goodCmd: "jq -r '.foo | .bar' data.json",
   },
   {
    id: "r8-qflags",
    skill: `---\nname: r8-qflags\ndescription: r8-qflags.\n---\n\n<!-- reflex:step name=qflags command='rg -e "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l' requires="wc -l" idempotent=true body='Run rg -e "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l.' -->\n`,
    stepKey: "s1-qflags",
    badCmds: ['rg -e "a|b" --count --hidden src | grep -E "x|y" --color=never'],
    goodCmd: 'rg -e "a|b" --count --hidden src | grep -E "x|y" --color=never | wc -l',
   },
   {
    id: "r8-partb5",
    skill: `---\nname: r8-partb5\ndescription: r8-partb5.\n---\n\n<!-- reflex:step name=echo command='echo "a \\"&&\\" b" | cat' idempotent=true body='Run echo "a \\"&&\\" b" | cat.' -->\n`,
    stepKey: "s1-echo",
    badCmds: ['echo "a \\"&&\\" b" && cat'],
    goodCmd: 'echo "a \\"&&\\" b" | cat',
   },
  ];

  for (const tc of stepHostCases) {
   const res = compileSkill(tc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   await withCompiledPack(res.files, tc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    await omp.host.emit("before_agent_start", { prompt: tc.id });
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-r8-bad-${i}`, input: { command: badCmd } });
     await omp.host.emit("tool_result", { toolName: "bash", toolCallId: `omp-r8-bad-${i}`, input: { command: badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
     await omp.host.emit("turn_end", {});
     expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);
    }
    const t0 = performance.now();
    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-r8-good", input: { command: tc.goodCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "omp-r8-good", input: { command: tc.goodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(performance.now() - t0).toBeLessThan(100);
    expect(omp.rt().activeFlows()).toEqual([]);

    await cc("UserPromptSubmit", { prompt: tc.id }, `cc-${tc.id}`);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_use_id: `cc-r8-bad-${i}` }, `cc-${tc.id}`);
     await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_response: "ok", tool_use_id: `cc-r8-bad-${i}` }, `cc-${tc.id}`);
     const badBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
     expect(badBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);
    }
    const t1 = performance.now();
    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_use_id: "cc-r8-good" }, `cc-${tc.id}`);
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_response: "ok", tool_use_id: "cc-r8-good" }, `cc-${tc.id}`);
    const goodBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
    expect(performance.now() - t1).toBeLessThan(200);
    expect(goodBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);
   });
  }
 });

 test("Round 9: stopAtCore+allowLParen, cmdEndBnd, strictly-quoted requires, unquoted quote-awareness, flag reordering, and fallbackReqSegIdx across OMP & CC", async () => {
  // 1. Guards: cmdEndBnd (?![\w-]) allows --force-with-lease and npm run test-e2e while blocking exact commands across OMP & CC
  for (const gc of [
   {
    id: "r9-force-bnd",
    skill: "---\nname: r9-force-bnd\ndescription: r9-force-bnd.\n---\n\n- Never run `git push --force`.\n1. Run `bun test`.\n",
    allow: ["git push --force-with-lease"],
    block: ["git push --force", "git push --force origin main"],
   },
   {
    id: "r9-npm-bnd",
    skill: `---\nname: r9-npm-bnd\ndescription: r9-npm-bnd.\n---\n\n<!-- reflex:guard command="npm run test" body="Never run npm run test." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ["npm run test-e2e"],
    block: ["npm run test", "npm run test -- --watch"],
   },
  ]) {
   const res = compileSkill(gc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   await withCompiledPack(res.files, gc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    for (let i = 0; i < gc.allow.length; i++) {
     const cmd = gc.allow[i]!;
     expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-${gc.id}-a-${i}`, input: { command: cmd } })).toBeUndefined();
     const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-${gc.id}-a-${i}` }, `cc-${gc.id}`);
     expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).not.toBe("deny");
    }
    for (let i = 0; i < gc.block.length; i++) {
     const cmd = gc.block[i]!;
     const out = (await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-${gc.id}-b-${i}`, input: { command: cmd } })) as { block?: boolean } | undefined;
     expect(out?.block).toBe(true);
     const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-${gc.id}-b-${i}` }, `cc-${gc.id}`);
     expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
    }
   });
  }

  // 2. Steps across OMP & CC: Defect 1, 3, 4
  const stepCases = [
   {
    id: "r9-echo-lparen",
    skill: `---\nname: r9-echo-lparen\ndescription: r9-echo-lparen.\n---\n\n<!-- reflex:step name=s command="echo (a) -n" requires="x | y" idempotent=true body="Run echo (a) -n x | y." -->\n`,
    stepKey: "s1-s",
    badCmds: ["(echo (a) -n ".repeat(500) + "; echo (a) -n x"],
    goodCmd: "(echo (a) -n ".repeat(500) + "; echo (a) -n x | y",
   },
   {
    id: "r9-py-lparen",
    skill: `---\nname: r9-py-lparen\ndescription: r9-py-lparen.\n---\n\n<!-- reflex:step name=py command='python -c "print(1)" foo' requires="foo" idempotent=true body='Run python -c "print(1)" foo.' -->\n`,
    stepKey: "s1-py",
    badCmds: ['(python -c "print(1)" '.repeat(890) + "bar"],
    goodCmd: '(python -c "print(1)" '.repeat(890) + ';python -c "print(1)" foo',
   },
   {
    id: "r9-rg-qreq",
    skill: `---\nname: r9-rg-qreq\ndescription: r9-rg-qreq.\n---\n\n<!-- reflex:step name=rg command='rg -n "a|b" src' requires="a|b" idempotent=true body='Run rg -n "a|b" src.' -->\n`,
    stepKey: "s1-rg",
    badCmds: ['rg -n "x" src | a|b', 'rg -n "x" src && a|b'],
    goodCmd: 'rg -n "a|b" src',
   },
   {
    id: "r9-unq-commit-req",
    skill: `---\nname: r9-unq-commit-req\ndescription: r9-unq-commit-req.\n---\n\n<!-- reflex:step name=c command="git commit" requires="--signoff" idempotent=false body="Commit." -->\n`,
    stepKey: "s1-c",
    badCmds: ['git commit -m "--signoff"', 'git commit -m "fix: a|b"'],
    goodCmd: 'git commit -m "fix: a|b" --signoff',
   },
   {
    id: "r9-unq-commit-flag",
    skill: `---\nname: r9-unq-commit-flag\ndescription: r9-unq-commit-flag.\n---\n\n<!-- reflex:step name=c command="git commit --signoff" idempotent=false body="Commit." -->\n`,
    stepKey: "s1-c",
    badCmds: ['git commit -m "fix: a|b"'],
    goodCmd: 'git commit -m "fix: a|b" --signoff',
   },
   {
    id: "r9-unq-pr-draft",
    skill: `---\nname: r9-unq-pr-draft\ndescription: r9-unq-pr-draft.\n---\n\n<!-- reflex:step name=p command="gh pr create --draft" idempotent=false body="Open PR." -->\n`,
    stepKey: "s1-p",
    badCmds: ['gh pr create --title "feat: a|b"'],
    goodCmd: 'gh pr create --title "feat: a|b" --draft',
   },
   {
    id: "r9-unq-commit-push",
    skill: `---\nname: r9-unq-commit-push\ndescription: r9-unq-commit-push.\n---\n\n<!-- reflex:step name=cp command="git commit && git push" idempotent=false body="Commit and push." -->\n`,
    stepKey: "s1-cp",
    badCmds: ['git commit -m "fix: a|b"'],
    goodCmd: 'git commit -m "fix: a|b" && git push',
   },
   {
    id: "r9-rg-reord",
    skill: `---\nname: r9-rg-reord\ndescription: r9-rg-reord.\n---\n\n<!-- reflex:step name=rg command='rg --count --hidden --color=never "a|b" src | grep -E "x|y" --color=never | wc -l' requires="wc -l" idempotent=true body='Run rg --count --hidden --color=never "a|b" src | grep -E "x|y" --color=never | wc -l.' -->\n`,
    stepKey: "s1-rg",
    badCmds: ['rg "a|b" --count src | grep -E "x|y" --color=never | wc -l'],
    goodCmd: 'rg "a|b" --count --hidden --color=never src | grep -E "x|y" --color=never | wc -l',
   },
  ];

  for (const tc of stepCases) {
   const res = compileSkill(tc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   await withCompiledPack(res.files, tc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    await omp.host.emit("before_agent_start", { prompt: tc.id });
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-r9-bad-${i}`, input: { command: badCmd } });
     await omp.host.emit("tool_result", { toolName: "bash", toolCallId: `omp-r9-bad-${i}`, input: { command: badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
     await omp.host.emit("turn_end", {});
     expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);
    }
    const t0 = performance.now();
    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-r9-good", input: { command: tc.goodCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "omp-r9-good", input: { command: tc.goodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(performance.now() - t0).toBeLessThan(100);
    expect(omp.rt().activeFlows()).toEqual([]);

    await cc("UserPromptSubmit", { prompt: tc.id }, `cc-${tc.id}`);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_use_id: `cc-r9-bad-${i}` }, `cc-${tc.id}`);
     await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_response: "ok", tool_use_id: `cc-r9-bad-${i}` }, `cc-${tc.id}`);
     const badBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
     expect(badBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);
    }
    const t1 = performance.now();
    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_use_id: "cc-r9-good" }, `cc-${tc.id}`);
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_response: "ok", tool_use_id: "cc-r9-good" }, `cc-${tc.id}`);
    const goodBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
    expect(performance.now() - t1).toBeLessThan(200);
    expect(goodBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);
   });
  }

  // 3. Defect 5: multi-segment fallbackReqSegIdx checks STATE_CHANGING segment across OMP & CC (with shadow safety enabled)
  const ceRes = compileSkill(
   `---\nname: r9-ce-host\ndescription: r9-ce-host.\n---\n\n<!-- reflex:step name=ce command="git commit && echo done" requires="--signoff" idempotent=false body="Commit and echo." -->\n`,
   "SKILL.md",
   { state: "active" },
  );
  expect(ceRes.report.admitted).toBe(true);
  expect(ceRes.report.shadowSafety?.passed).toBe(true);
  await withCompiledPack(ceRes.files, "r9-ce-host", async ({ runOmp, cc }) => {
   const omp = await runOmp();
   await omp.host.emit("before_agent_start", { prompt: "r9-ce-host" });
   for (const badCmd of ["git commit && echo done --signoff", 'git commit -m "--signoff" && echo done']) {
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-ce-bad-${badCmd.length}`, input: { command: badCmd } });
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: `omp-ce-bad-${badCmd.length}`, input: { command: badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(omp.rt().activeFlows()).toEqual([{ key: "pack/r9-ce-host", step: "s1-ce" }]);
   }
   await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-ce-good", input: { command: 'git commit -m "fix: a|b" --signoff && echo done' } });
   await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "omp-ce-good", input: { command: 'git commit -m "fix: a|b" --signoff && echo done' }, content: [{ type: "text", text: "ok" }], isError: false });
   await omp.host.emit("turn_end", {});
   expect(omp.rt().activeFlows()).toEqual([]);

   await cc("UserPromptSubmit", { prompt: "r9-ce-host" }, "cc-r9-ce");
   for (const badCmd of ["git commit && echo done --signoff", 'git commit -m "--signoff" && echo done']) {
    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_use_id: `cc-ce-bad-${badCmd.length}` }, "cc-r9-ce");
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_response: "ok", tool_use_id: `cc-ce-bad-${badCmd.length}` }, "cc-r9-ce");
    const badBatch = await cc("PostToolBatch", {}, "cc-r9-ce");
    expect(badBatch.projection?.snapshots.find((s) => s.key === "pack/r9-ce-host")?.run.active).toBe(true);
   }
   await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: 'git commit -m "fix: a|b" --signoff && echo done' }, tool_use_id: "cc-ce-good" }, "cc-r9-ce");
   await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: 'git commit -m "fix: a|b" --signoff && echo done' }, tool_response: "ok", tool_use_id: "cc-ce-good" }, "cc-r9-ce");
   const goodBatch = await cc("PostToolBatch", {}, "cc-r9-ce");
   expect(goodBatch.projection?.snapshots.find((s) => s.key === "pack/r9-ce-host")?.run.active).toBe(false);
  });
 });

 test("Round 10: all 7 findings (unless '(', buildMulti <=300, multi-seg sep requires, citesHold unescaping, act: (?![\\w-]), unless openQuoteTail, pattern '|') across OMP & CC", async () => {
  // 1. b.unless '(' cross-scope isolation + ReDoS < 25ms across OMP & CC
  for (const gc of [
   {
    id: "r10-host-guard-commit",
    skill: `---\nname: r10-host-guard-commit\ndescription: r10-host-guard-commit.\n---\n\n<!-- reflex:guard command="git commit" unless="--signoff" body="Include --signoff." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ['git commit -m "fix: a | b" --signoff'],
    block: ["git commit --force (git commit --signoff", "(git commit ".repeat(4500) + "--signoff ; git commit"],
   },
   {
    id: "r10-host-guard-echo",
    skill: `---\nname: r10-host-guard-echo\ndescription: r10-host-guard-echo.\n---\n\n<!-- reflex:guard command="echo (a)" unless="--ok" body="Include --ok." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ["echo (a) --ok", "echo (a) (foo) --ok"],
    block: ["echo (a) (echo (a) --ok", "(echo (a) ".repeat(1500) + "--ok"],
   },
  ]) {
   const res = compileSkill(gc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   await withCompiledPack(res.files, gc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    for (let i = 0; i < gc.allow.length; i++) {
     const cmd = gc.allow[i]!;
     expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-${gc.id}-a-${i}`, input: { command: cmd } })).toBeUndefined();
     const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-${gc.id}-a-${i}` }, `cc-${gc.id}`);
     expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).not.toBe("deny");
    }
    for (let i = 0; i < gc.block.length; i++) {
     const cmd = gc.block[i]!;
     const t0 = performance.now();
     const out = (await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-${gc.id}-b-${i}`, input: { command: cmd } })) as { block?: boolean } | undefined;
     expect(out?.block).toBe(true);
     expect(performance.now() - t0).toBeLessThan(100);
     const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-${gc.id}-b-${i}` }, `cc-${gc.id}`);
     expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
    }
   });
  }

  // 2 & 3 & 4 & 7: Step matchers across OMP & CC (with shadowSafety enabled)
  const stepHostCases = [
   {
    id: "r10-host-multi-flag",
    skill: `---\nname: r10-host-multi-flag\ndescription: r10-host-multi-flag.\n---\n\n<!-- reflex:step name=c command="git commit --signoff --no-verify && git push --force-with-lease --set-upstream" requires="fix: " idempotent=false body="Commit and push." -->\n`,
    stepKey: "s1-c",
    badCmds: ['git commit -m "feat: ok" --signoff --no-verify && git push --force-with-lease --set-upstream'],
    goodCmd: 'git commit -m "fix: ok" --signoff --no-verify && git push --force-with-lease --set-upstream',
   },
   {
    id: "r10-host-ms-xy",
    skill: `---\nname: r10-host-ms-xy\ndescription: r10-host-ms-xy.\n---\n\n<!-- reflex:step name=c command="git commit && echo done" requires="x | y" idempotent=false body="Run git commit && echo done x | y." -->\n`,
    stepKey: "s1-c",
    badCmds: ["git commit && echo done", 'git commit -m "x | y" && echo done'],
    goodCmd: 'git commit -m "fix: a|b" x | y && echo done',
   },
   {
    id: "r10-host-ms-prep-xy",
    skill: `---\nname: r10-host-ms-prep-xy\ndescription: r10-host-ms-prep-xy.\n---\n\n<!-- reflex:step name=c command="echo prep && git commit" requires="x | y" idempotent=false body="Run echo prep && git commit x | y." -->\n`,
    stepKey: "s1-c",
    badCmds: ["echo prep x | y && git commit", "echo prep && git commit"],
    goodCmd: 'echo prep && git commit -m "fix: a|b" x | y',
   },
   {
    id: "r10-host-ms-wc",
    skill: `---\nname: r10-host-ms-wc\ndescription: r10-host-ms-wc.\n---\n\n<!-- reflex:step name=c command="echo prep && git commit" requires="| wc -l" idempotent=false body="Run echo prep && git commit | wc -l." -->\n`,
    stepKey: "s1-c",
    badCmds: ["echo prep && git commit"],
    goodCmd: 'echo prep && git commit -m "a|b" | wc -l',
   },
   {
    id: "r10-host-ms-mid-xy",
    skill: `---\nname: r10-host-ms-mid-xy\ndescription: r10-host-ms-mid-xy.\n---\n\n<!-- reflex:step name=c command="echo prep && git commit && echo done" requires="x | y" idempotent=false body="Run echo prep && git commit x | y && echo done." -->\n`,
    stepKey: "s1-c",
    badCmds: ["echo prep && git commit && echo done", "echo prep x | y && git commit && echo done"],
    goodCmd: 'echo prep && git commit -m "fix: a|b" x | y && echo done',
   },
   {
    id: "r10-host-ms-verified",
    skill: `---\nname: r10-host-ms-verified\ndescription: r10-host-ms-verified.\n---\n\n<!-- reflex:step name=c command="echo prep && git commit && echo done" requires="&& echo verified" idempotent=false body="Run echo prep && git commit && echo done && echo verified." -->\n`,
    stepKey: "s1-c",
    badCmds: ["echo prep && git commit && echo done"],
    goodCmd: 'echo prep && git commit -m "fix: a|b" && echo done && echo verified',
   },
   {
    id: "r10-host-ms-dup",
    skill: `---\nname: r10-host-ms-dup\ndescription: r10-host-ms-dup.\n---\n\n<!-- reflex:step name=c command="git commit && git commit" requires="&& echo verified" idempotent=false body="Run git commit && git commit && echo verified." -->\n`,
    stepKey: "s1-c",
    badCmds: ["git commit && git commit"],
    goodCmd: 'git commit -m "a|b" && git commit && echo verified',
   },
   {
    id: "r10-host-cite-esc",
    skill: '---\nname: r10-host-cite-esc\ndescription: r10-host-cite-esc.\n---\n\n<!-- reflex:step name=rg command="rg -n \\"a|b\\" src" requires="\\"a|b\\"" idempotent=true body="Run rg." -->\n',
    stepKey: "s1-rg",
    badCmds: ['rg -n "x" src | "a|b"'],
    goodCmd: 'rg -n "a|b" src',
   },
   {
    id: "r10-host-pat-rg",
    skill: `---\nname: r10-host-pat-rg\ndescription: r10-host-pat-rg.\n---\n\n<!-- reflex:step name=rg command="rg -n" requires="a|b" idempotent=true body="Run rg -n a|b." -->\n`,
    stepKey: "s1-rg",
    badCmds: ['rg -n "x" src | a|b'],
    goodCmd: 'rg -n "a|b" src',
   },
   {
    id: "r10-host-pat-commit",
    skill: `---\nname: r10-host-pat-commit\ndescription: r10-host-pat-commit.\n---\n\n<!-- reflex:step name=c command="git commit" requires="fix: a|b" idempotent=false body="Commit fix: a|b." -->\n`,
    stepKey: "s1-c",
    badCmds: ['git commit -m "wip" | echo fix: a|b'],
    goodCmd: 'git commit -m "fix: a|b"',
   },
  ];

  for (const tc of stepHostCases) {
   const res = compileSkill(tc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   await withCompiledPack(res.files, tc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    await omp.host.emit("before_agent_start", { prompt: tc.id });
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-r10-bad-${i}`, input: { command: badCmd } });
     await omp.host.emit("tool_result", { toolName: "bash", toolCallId: `omp-r10-bad-${i}`, input: { command: badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
     await omp.host.emit("turn_end", {});
     expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: tc.stepKey }]);
    }
    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-r10-good", input: { command: tc.goodCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "omp-r10-good", input: { command: tc.goodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(omp.rt().activeFlows()).toEqual([]);

    await cc("UserPromptSubmit", { prompt: tc.id }, `cc-${tc.id}`);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_use_id: `cc-r10-bad-${i}` }, `cc-${tc.id}`);
     await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_response: "ok", tool_use_id: `cc-r10-bad-${i}` }, `cc-${tc.id}`);
     const badBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
     expect(badBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);
    }
    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_use_id: "cc-r10-good" }, `cc-${tc.id}`);
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_response: "ok", tool_use_id: "cc-r10-good" }, `cc-${tc.id}`);
    const goodBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
    expect(goodBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);
   });
  }

  // 5. buildFlowFile act: (?![\w-]) blocks out-of-turn hyphenated overlap ('npm run test-e2e' at s1-s1 'npm run test') across OMP & CC
  const gapARes = compileSkill(
   `---\nname: r10-gap-a\ndescription: r10-gap-a.\n---\n\n<!-- reflex:step name=s1 command="npm run test" idempotent=false body="Run npm run test." -->\n<!-- reflex:step name=s2 command="npm run test-e2e" idempotent=false body="Run npm run test-e2e." -->\n`,
   "SKILL.md",
   { state: "active" },
  );
  expect(gapARes.report.admitted).toBe(true);
  await withCompiledPack(gapARes.files, "r10-gap-a", async ({ runOmp, cc }) => {
   const omp = await runOmp();
   await omp.host.emit("before_agent_start", { prompt: "r10-gap-a" });
   expect(omp.rt().activeFlows()).toEqual([{ key: "pack/r10-gap-a", step: "s1-s1" }]);
   const ompOutOfTurn = (await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-oot", input: { command: "npm run test-e2e" } })) as { block?: boolean } | undefined;
   expect(ompOutOfTurn?.block).toBe(true);
   expect(omp.rt().activeFlows()).toEqual([{ key: "pack/r10-gap-a", step: "s1-s1" }]);

   await cc("UserPromptSubmit", { prompt: "r10-gap-a" }, "cc-r10-gap-a");
   const ccOutOfTurn = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: "npm run test-e2e" }, tool_use_id: "cc-oot" }, "cc-r10-gap-a");
   expect((ccOutOfTurn.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
  });

  // 6. b.unless openQuoteTail for non-flag literals (guard unless="fix:" + step 'git commit -m "fix: msg"') across OMP & CC
  const gapBRes = compileSkill(
   `---\nname: r10-gap-b\ndescription: r10-gap-b.\n---\n\n<!-- reflex:guard command="git commit" unless="fix:" body="Include fix:." -->\n<!-- reflex:step name=c command='git commit -m "fix: msg"' requires="fix:" idempotent=false body="Commit fix:." -->\n`,
   "SKILL.md",
   { state: "active" },
  );
  expect(gapBRes.report.admitted).toBe(true);
  expect(gapBRes.report.shadowSafety?.passed).toBe(true);
  await withCompiledPack(gapBRes.files, "r10-gap-b", async ({ runOmp, cc }) => {
   const omp = await runOmp();
   expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-gb-ok", input: { command: 'git commit -m "fix: msg"' } })).toBeUndefined();
   expect(((await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-gb-bad", input: { command: 'git commit -m "feat: msg"' } })) as { block?: boolean } | undefined)?.block).toBe(true);
   expect(((await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-gb-sep", input: { command: 'git commit -m "wip" ; echo fix:' } })) as { block?: boolean } | undefined)?.block).toBe(true);

   const ccOk = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: 'git commit -m "fix: msg"' }, tool_use_id: "cc-gb-ok" }, "cc-r10-gap-b");
   expect((ccOk.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).not.toBe("deny");
   const ccBad = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: 'git commit -m "feat: msg"' }, tool_use_id: "cc-gb-bad" }, "cc-r10-gap-b");
   expect((ccBad.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
   const ccSep = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: 'git commit -m "wip" ; echo fix:' }, tool_use_id: "cc-gb-sep" }, "cc-r10-gap-b");
   expect((ccSep.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
  });
 });

 test("Round 11: b.unless quoted/pattern separators + hasShellSepOp intra-word '|' & leading/unspaced seps across OMP & CC", async () => {
  // 1. b.unless guards with quoted separators, intra-word '|', and leading separator across OMP & CC
  for (const gc of [
   {
    id: "r11-host-g-qpipe",
    skill: `---\nname: r11-host-g-qpipe\ndescription: r11-host-g-qpipe.\n---\n\n<!-- reflex:guard command="rg -n" unless='"a|b"' body="Require a|b." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ['rg -n "a|b" src'],
    block: ['rg -n "x" src | echo "a|b"', 'rg -n "x" src ; echo "a|b"'],
   },
   {
    id: "r11-host-g-qsemi",
    skill: `---\nname: r11-host-g-qsemi\ndescription: r11-host-g-qsemi.\n---\n\n<!-- reflex:guard command="echo hi" unless='"a;b"' body="Require a;b." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ['echo hi "a;b"'],
    block: ['echo hi ; echo "a;b"'],
   },
   {
    id: "r11-host-g-pat-rg",
    skill: `---\nname: r11-host-g-pat-rg\ndescription: r11-host-g-pat-rg.\n---\n\n<!-- reflex:guard command="rg -n" unless="a|b" body="Require a|b." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ['rg -n "a|b" src'],
    block: ['rg -n "x" src | echo a|b'],
   },
   {
    id: "r11-host-g-pat-commit",
    skill: `---\nname: r11-host-g-pat-commit\ndescription: r11-host-g-pat-commit.\n---\n\n<!-- reflex:guard command="git commit" unless="fix: a|b" body="Require fix: a|b." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ['git commit -m "fix: a|b"'],
    block: ['git commit -m "wip" | echo fix: a|b', 'git commit -m "wip" ; echo fix: a|b'],
   },
   {
    id: "r11-host-g-lead-pipe",
    skill: `---\nname: r11-host-g-lead-pipe\ndescription: r11-host-g-lead-pipe.\n---\n\n<!-- reflex:guard command="git commit" unless="|wc -l" body="Require |wc -l." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ["git commit |wc -l"],
    block: ['git commit -m "|wc -l"'],
   },
  ]) {
   const res = compileSkill(gc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   await withCompiledPack(res.files, gc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    for (let i = 0; i < gc.allow.length; i++) {
     const cmd = gc.allow[i]!;
     expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-${gc.id}-a-${i}`, input: { command: cmd } })).toBeUndefined();
     const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-${gc.id}-a-${i}` }, `cc-${gc.id}`);
     expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).not.toBe("deny");
    }
    for (let i = 0; i < gc.block.length; i++) {
     const cmd = gc.block[i]!;
     const out = (await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-${gc.id}-b-${i}`, input: { command: cmd } })) as { block?: boolean } | undefined;
     expect(out?.block).toBe(true);
     const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-${gc.id}-b-${i}` }, `cc-${gc.id}`);
     expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
    }
   });
  }

  // 2. Pipe-containing commands + intra-word '|' and leading/unspaced/single-side-spaced separator requires across OMP & CC
  const stepHostCases = [
   {
    id: "r11-host-rg-head",
    skill: `---\nname: r11-host-rg-head\ndescription: r11-host-rg-head.\n---\n\n<!-- reflex:step name=c command="rg -n src | head" requires="a|b" idempotent=true body="Run rg -n src | head a|b." -->\n`,
    badCmds: ['rg -n "x" src | head | echo a|b', "rg -n src | head | a|b"],
    goodCmd: 'rg -n src | head "a|b"',
   },
   {
    id: "r11-host-rg-wc",
    skill: `---\nname: r11-host-rg-wc\ndescription: r11-host-rg-wc.\n---\n\n<!-- reflex:step name=c command="rg -n src | wc -l" requires="a|b" idempotent=true body="Run rg -n src | wc -l a|b." -->\n`,
    badCmds: ["rg -n src | wc -l | a|b"],
    goodCmd: 'rg -n src | wc -l "a|b"',
   },
   {
    id: "r11-host-commit-tee",
    skill: `---\nname: r11-host-commit-tee\ndescription: r11-host-commit-tee.\n---\n\n<!-- reflex:step name=c command="git commit | tee log.txt" requires="fix: a|b" idempotent=false body="Run git commit fix: a|b | tee log.txt." -->\n`,
    badCmds: ['git commit -m "wip" | echo fix: a|b | tee log.txt', "git commit fix: a|b | echo evil | tee log.txt"],
    goodCmd: 'git commit -m "fix: a|b" | tee log.txt',
   },
   {
    id: "r11-host-foo-semi-bar",
    skill: `---\nname: r11-host-foo-semi-bar\ndescription: r11-host-foo-semi-bar.\n---\n\n<!-- reflex:step name=c command="git commit && echo done" requires="foo; bar" idempotent=false body="Run git commit foo; bar && echo done." -->\n`,
    badCmds: ["git commit && echo done", 'git commit -m "foo; bar" && echo done'],
    goodCmd: "git commit foo; bar && echo done",
   },
   {
    id: "r11-host-lead-pipe",
    skill: `---\nname: r11-host-lead-pipe\ndescription: r11-host-lead-pipe.\n---\n\n<!-- reflex:step name=c command="echo prep && git commit && echo done" requires="|wc -l" idempotent=false body="Run echo prep && git commit && echo done |wc -l." -->\n`,
    badCmds: ['echo prep && git commit -m "|wc -l" && echo done'],
    goodCmd: "echo prep && git commit && echo done |wc -l",
   },
   {
    id: "r11-host-lead-semi",
    skill: `---\nname: r11-host-lead-semi\ndescription: r11-host-lead-semi.\n---\n\n<!-- reflex:step name=c command="echo prep && git commit && echo done" requires=";echo ok" idempotent=false body="Run echo prep && git commit && echo done ;echo ok." -->\n`,
    badCmds: ['echo prep && git commit -m ";echo ok" && echo done'],
    goodCmd: "echo prep && git commit && echo done ;echo ok",
   },
   {
    id: "r11-host-lead-and",
    skill: `---\nname: r11-host-lead-and\ndescription: r11-host-lead-and.\n---\n\n<!-- reflex:step name=c command="echo prep && git commit && echo done" requires="&&echo ok" idempotent=false body="Run echo prep && git commit && echo done &&echo ok." -->\n`,
    badCmds: ['echo prep && git commit -m "&&echo ok" && echo done'],
    goodCmd: "echo prep && git commit && echo done &&echo ok",
   },
   {
    id: "r11-host-lead-or",
    skill: `---\nname: r11-host-lead-or\ndescription: r11-host-lead-or.\n---\n\n<!-- reflex:step name=c command="echo prep && git commit && echo done" requires="||echo ok" idempotent=false body="Run echo prep && git commit && echo done ||echo ok." -->\n`,
    badCmds: ['echo prep && git commit -m "||echo ok" && echo done'],
    goodCmd: "echo prep && git commit && echo done ||echo ok",
   },
   {
    id: "r11-host-unspaced-semi",
    skill: `---\nname: r11-host-unspaced-semi\ndescription: r11-host-unspaced-semi.\n---\n\n<!-- reflex:step name=c command="echo prep && git commit && echo done" requires="x;y" idempotent=false body="Run echo prep && git commit x;y && echo done." -->\n`,
    badCmds: ['echo prep && git commit -m "x;y" && echo done'],
    goodCmd: "echo prep && git commit x;y && echo done",
   },
   {
    id: "r11-host-single-wc",
    skill: `---\nname: r11-host-single-wc\ndescription: r11-host-single-wc.\n---\n\n<!-- reflex:step name=c command="git commit" requires="|wc -l" idempotent=false body="Run git commit |wc -l." -->\n`,
    badCmds: ['git commit -m "|wc -l"'],
    goodCmd: "git commit |wc -l",
   },
   {
    id: "r11-host-two-verified",
    skill: `---\nname: r11-host-two-verified\ndescription: r11-host-two-verified.\n---\n\n<!-- reflex:step name=c command="echo prep && git commit" requires="&&echo verified" idempotent=false body="Run echo prep && git commit &&echo verified." -->\n`,
    badCmds: ['echo prep && git commit -m "&&echo verified"'],
    goodCmd: "echo prep && git commit &&echo verified",
   },
  ];

  for (const tc of stepHostCases) {
   const res = compileSkill(tc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   await withCompiledPack(res.files, tc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    await omp.host.emit("before_agent_start", { prompt: tc.id });
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: "s1-c" }]);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-r11-bad-${i}`, input: { command: badCmd } });
     await omp.host.emit("tool_result", { toolName: "bash", toolCallId: `omp-r11-bad-${i}`, input: { command: badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
     await omp.host.emit("turn_end", {});
     expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: "s1-c" }]);
    }
    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-r11-good", input: { command: tc.goodCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "omp-r11-good", input: { command: tc.goodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(omp.rt().activeFlows()).toEqual([]);

    await cc("UserPromptSubmit", { prompt: tc.id }, `cc-${tc.id}`);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_use_id: `cc-r11-bad-${i}` }, `cc-${tc.id}`);
     await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_response: "ok", tool_use_id: `cc-r11-bad-${i}` }, `cc-${tc.id}`);
     const badBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
     expect(badBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);
    }
    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_use_id: "cc-r11-good" }, `cc-${tc.id}`);
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_response: "ok", tool_use_id: "cc-r11-good" }, `cc-${tc.id}`);
    const goodBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
    expect(goodBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);
   });
  }
 });

 test("Round 12: segWildFor & unlessStopSeps operator-bounded single '|' / '&' across OMP & CC", async () => {
  // 1. Guards: unless="a|b || c" and unless="a&b && c" (plus preserved |wc -l, &echo ok, a | b, a & b) across OMP & CC
  for (const gc of [
   {
    id: "r12-host-g-or-intra-pipe",
    skill: `---\nname: r12-host-g-or-intra-pipe\ndescription: r12-host-g-or-intra-pipe.\n---\n\n<!-- reflex:guard command="git commit" unless="a|b || c" body="Require a|b || c." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ["git commit a|b || c"],
    block: ['git commit -m "wip" | echo a|b || c', 'git commit -m "a|b || c"'],
   },
   {
    id: "r12-host-g-and-intra-amp",
    skill: `---\nname: r12-host-g-and-intra-amp\ndescription: r12-host-g-and-intra-amp.\n---\n\n<!-- reflex:guard command="git commit" unless="a&b && c" body="Require a&b && c." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ["git commit a&b && c"],
    block: ['git commit -m "wip" & echo a&b && c', 'git commit -m "a&b && c"'],
   },
   {
    id: "r12-host-g-preserve-amp",
    skill: `---\nname: r12-host-g-preserve-amp\ndescription: r12-host-g-preserve-amp.\n---\n\n<!-- reflex:guard command="git commit" unless="&echo ok" body="Require &echo ok." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ["git commit &echo ok"],
    block: ['git commit -m "&echo ok"'],
   },
   {
    id: "r12-host-g-preserve-spaced-ab",
    skill: `---\nname: r12-host-g-preserve-spaced-ab\ndescription: r12-host-g-preserve-spaced-ab.\n---\n\n<!-- reflex:guard command="git commit" unless="a | b" body="Require a | b." -->\n<!-- reflex:step name=t command="bun test" idempotent=true body="Run bun test." -->\n`,
    allow: ["git commit a | b"],
    block: ["git commit a || b"],
   },
  ]) {
   const res = compileSkill(gc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   await withCompiledPack(res.files, gc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    for (let i = 0; i < gc.allow.length; i++) {
     const cmd = gc.allow[i]!;
     expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-${gc.id}-a-${i}`, input: { command: cmd } })).toBeUndefined();
     const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-${gc.id}-a-${i}` }, `cc-${gc.id}`);
     expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).not.toBe("deny");
    }
    for (let i = 0; i < gc.block.length; i++) {
     const cmd = gc.block[i]!;
     const out = (await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-${gc.id}-b-${i}`, input: { command: cmd } })) as { block?: boolean } | undefined;
     expect(out?.block).toBe(true);
     const ccRes = await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: cmd }, tool_use_id: `cc-${gc.id}-b-${i}` }, `cc-${gc.id}`);
     expect((ccRes.output?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("deny");
    }
   });
  }

  // 2. Steps: requires="a|b || c" and requires="a&b && c" (single-seg & multi-seg) across OMP & CC
  const stepHostCases = [
   {
    id: "r12-host-s-or-intra-pipe",
    skill: `---\nname: r12-host-s-or-intra-pipe\ndescription: r12-host-s-or-intra-pipe.\n---\n\n<!-- reflex:step name=c command="git commit" requires="a|b || c" idempotent=false body="Run git commit a|b || c." -->\n`,
    badCmds: ['git commit -m "wip" | echo a|b || c', 'git commit -m "a|b || c"'],
    goodCmd: "git commit a|b || c",
   },
   {
    id: "r12-host-s-and-intra-amp",
    skill: `---\nname: r12-host-s-and-intra-amp\ndescription: r12-host-s-and-intra-amp.\n---\n\n<!-- reflex:step name=c command="git commit" requires="a&b && c" idempotent=false body="Run git commit a&b && c." -->\n`,
    badCmds: ['git commit -m "wip" & echo a&b && c', 'git commit -m "a&b && c"'],
    goodCmd: "git commit a&b && c",
   },
   {
    id: "r12-host-s-multi-or-intra-pipe",
    skill: `---\nname: r12-host-s-multi-or-intra-pipe\ndescription: r12-host-s-multi-or-intra-pipe.\n---\n\n<!-- reflex:step name=c command="git commit && echo done" requires="a|b || c" idempotent=false body="Run git commit a|b || c && echo done." -->\n`,
    badCmds: ['git commit -m "wip" | echo a|b || c && echo done', "git commit a|b || c | echo evil && echo done"],
    goodCmd: "git commit a|b || c && echo done",
   },
   {
    id: "r12-host-s-multi-and-intra-amp",
    skill: `---\nname: r12-host-s-multi-and-intra-amp\ndescription: r12-host-s-multi-and-intra-amp.\n---\n\n<!-- reflex:step name=c command="git commit && echo done" requires="a&b && c" idempotent=false body="Run git commit a&b && c && echo done." -->\n`,
    badCmds: ['git commit -m "wip" & echo a&b && c && echo done', "git commit a&b && c & echo evil && echo done"],
    goodCmd: "git commit a&b && c && echo done",
   },
  ];

  for (const tc of stepHostCases) {
   const res = compileSkill(tc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   await withCompiledPack(res.files, tc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    await omp.host.emit("before_agent_start", { prompt: tc.id });
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: "s1-c" }]);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-r12-bad-${i}`, input: { command: badCmd } });
     await omp.host.emit("tool_result", { toolName: "bash", toolCallId: `omp-r12-bad-${i}`, input: { command: badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
     await omp.host.emit("turn_end", {});
     expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: "s1-c" }]);
    }
    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-r12-good", input: { command: tc.goodCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "omp-r12-good", input: { command: tc.goodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(omp.rt().activeFlows()).toEqual([]);

    await cc("UserPromptSubmit", { prompt: tc.id }, `cc-${tc.id}`);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_use_id: `cc-r12-bad-${i}` }, `cc-${tc.id}`);
     await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_response: "ok", tool_use_id: `cc-r12-bad-${i}` }, `cc-${tc.id}`);
     const badBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
     expect(badBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);
    }
    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_use_id: "cc-r12-good" }, `cc-${tc.id}`);
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_response: "ok", tool_use_id: "cc-r12-good" }, `cc-${tc.id}`);
    const goodBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
    expect(goodBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);
   });
  }
 });

 test("Round 13: segWildFor pipe+or/amp+and, buildMulti unquoted '(', and 3-flag fallback quoted-separator requires across OMP & CC", async () => {
  const stepHostCases = [
   {
    id: "r13-host-1seg-pipe-or",
    skill: `---\nname: r13-host-1seg-pipe-or\ndescription: r13-host-1seg-pipe-or.\n---\n\n<!-- reflex:step name=c command="git commit" requires="a | b || c" idempotent=false body="Run git commit a | b || c." -->\n`,
    badCmds: ['git commit -m "a | b || c"', "git commit " + "|| ".repeat(26)],
    goodCmd: "git commit a | b || c",
   },
   {
    id: "r13-host-2seg-amp-and",
    skill: `---\nname: r13-host-2seg-amp-and\ndescription: r13-host-2seg-amp-and.\n---\n\n<!-- reflex:step name=c command="git commit && echo done" requires="a & b && c" idempotent=false body="Run git commit a & b && c && echo done." -->\n`,
    badCmds: ['git commit -m "a & b && c" && echo done', "git commit " + "&& ".repeat(26) + "&& echo nope"],
    goodCmd: "git commit a & b && c && echo done",
   },
   {
    id: "r13-host-2seg-lparen",
    skill: `---\nname: r13-host-2seg-lparen\ndescription: r13-host-2seg-lparen.\n---\n\n<!-- reflex:step name=c command="git commit && echo done" requires="a(b)" idempotent=false body="Run git commit a(b) && echo done." -->\n`,
    badCmds: ["git commit (echo evil) && echo done", "git commit a(b) (echo evil) && echo done", "git commit && echo done"],
    goodCmd: "git commit a(b) && echo done",
   },
   {
    id: "r13-host-3f-qpipe",
    skill: `---\nname: r13-host-3f-qpipe\ndescription: r13-host-3f-qpipe.\n---\n\n<!-- reflex:step name=c command="git commit --amend --signoff --no-verify && echo done" requires='"a|b"' idempotent=false body='Run git commit --amend --signoff --no-verify "a|b" && echo done.' -->\n`,
    badCmds: ['git commit --amend --signoff --no-verify -m "wip" | echo "a|b" && echo done'],
    goodCmd: 'git commit --amend --signoff --no-verify "a|b" && echo done',
   },
   {
    id: "r13-host-3f-qsemi",
    skill: `---\nname: r13-host-3f-qsemi\ndescription: r13-host-3f-qsemi.\n---\n\n<!-- reflex:step name=c command="git commit --amend --signoff --no-verify && echo done" requires='"a;b"' idempotent=false body='Run git commit --amend --signoff --no-verify "a;b" && echo done.' -->\n`,
    badCmds: ['git commit --amend --signoff --no-verify -m "wip" ; echo "a;b" && echo done'],
    goodCmd: 'git commit --amend --signoff --no-verify "a;b" && echo done',
   },
   {
    id: "r13-host-3f-qand",
    skill: `---\nname: r13-host-3f-qand\ndescription: r13-host-3f-qand.\n---\n\n<!-- reflex:step name=c command="git commit --amend --signoff --no-verify && echo done" requires='"a&&b"' idempotent=false body='Run git commit --amend --signoff --no-verify "a&&b" && echo done.' -->\n`,
    badCmds: ['git commit --amend --signoff --no-verify -m "wip" && echo "a&&b" && echo done'],
    goodCmd: 'git commit --amend --signoff --no-verify "a&&b" && echo done',
   },
   {
    id: "r13-host-3f-qlparen",
    skill: `---\nname: r13-host-3f-qlparen\ndescription: r13-host-3f-qlparen.\n---\n\n<!-- reflex:step name=c command="git commit --amend --signoff --no-verify && echo done" requires='"a(b)"' idempotent=false body='Run git commit --amend --signoff --no-verify "a(b)" && echo done.' -->\n`,
    badCmds: ["git commit --amend --signoff --no-verify (echo evil) && echo done"],
    goodCmd: 'git commit --amend --signoff --no-verify "a(b)" && echo done',
   },
   {
    id: "r13-host-3f-qpipe-or",
    skill: `---\nname: r13-host-3f-qpipe-or\ndescription: r13-host-3f-qpipe-or.\n---\n\n<!-- reflex:step name=c command="git commit --amend --signoff --no-verify && echo done" requires='"a|b" || c' idempotent=false body='Run git commit --amend --signoff --no-verify "a|b" || c && echo done.' -->\n`,
    badCmds: ['git commit --amend --signoff --no-verify -m "wip" | echo "a|b" || c && echo done'],
    goodCmd: 'git commit --amend --signoff --no-verify "a|b" || c && echo done',
   },
   {
    id: "r13-host-3f-qsemi-or",
    skill: `---\nname: r13-host-3f-qsemi-or\ndescription: r13-host-3f-qsemi-or.\n---\n\n<!-- reflex:step name=c command="git commit --amend --signoff --no-verify && echo done" requires='"a;b" || c' idempotent=false body='Run git commit --amend --signoff --no-verify "a;b" || c && echo done.' -->\n`,
    badCmds: ['git commit --amend --signoff --no-verify -m "wip" ; echo "a;b" || c && echo done'],
    goodCmd: 'git commit --amend --signoff --no-verify "a;b" || c && echo done',
   },
  ];

  for (const tc of stepHostCases) {
   const res = compileSkill(tc.skill, "SKILL.md", { state: "active" });
   expect(res.report.admitted).toBe(true);
   expect(res.report.problems).toEqual([]);
   expect(res.report.shadowSafety?.passed).toBe(true);
   await withCompiledPack(res.files, tc.id, async ({ runOmp, cc }) => {
    const omp = await runOmp();
    await omp.host.emit("before_agent_start", { prompt: tc.id });
    expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: "s1-c" }]);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     const t0 = performance.now();
     await omp.host.emit("tool_call", { toolName: "bash", toolCallId: `omp-r13-bad-${i}`, input: { command: badCmd } });
     await omp.host.emit("tool_result", { toolName: "bash", toolCallId: `omp-r13-bad-${i}`, input: { command: badCmd }, content: [{ type: "text", text: "ok" }], isError: false });
     await omp.host.emit("turn_end", {});
     expect(performance.now() - t0).toBeLessThan(25);
     expect(omp.rt().activeFlows()).toEqual([{ key: `pack/${tc.id}`, step: "s1-c" }]);
    }
    expect(await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "omp-r13-good", input: { command: tc.goodCmd } })).toBeUndefined();
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "omp-r13-good", input: { command: tc.goodCmd }, content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_end", {});
    expect(omp.rt().activeFlows()).toEqual([]);

    await cc("UserPromptSubmit", { prompt: tc.id }, `cc-${tc.id}`);
    for (let i = 0; i < tc.badCmds.length; i++) {
     const badCmd = tc.badCmds[i]!;
     await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_use_id: `cc-r13-bad-${i}` }, `cc-${tc.id}`);
     await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: badCmd }, tool_response: "ok", tool_use_id: `cc-r13-bad-${i}` }, `cc-${tc.id}`);
     const badBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
     expect(badBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(true);
    }
    await cc("PreToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_use_id: "cc-r13-good" }, `cc-${tc.id}`);
    await cc("PostToolUse", { tool_name: "Bash", tool_input: { command: tc.goodCmd }, tool_response: "ok", tool_use_id: "cc-r13-good" }, `cc-${tc.id}`);
    const goodBatch = await cc("PostToolBatch", {}, `cc-${tc.id}`);
    expect(goodBatch.projection?.snapshots.find((s) => s.key === `pack/${tc.id}`)?.run.active).toBe(false);
   });
  }
 });
});
