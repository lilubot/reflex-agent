import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { compileSkill } from "../../../scripts/compile-skill.ts";
import { compiledProvenance } from "../../../src/loop/dashboard.ts";
import type { SkillCompileReport } from "../../../src/types.ts";
import { assert, assertContains, assertDefined, assertEqual } from "../lib/assert.ts";
import { CCSessionDriver, ccIsBlocked } from "../lib/cc-driver.ts";
import {
  runCompileSkill,
  runFlowCheck,
  runFlowReplay,
  runG2ReadinessCheck,
  runSkillLintText,
} from "../lib/cli-driver.ts";
import { startOmpDriver } from "../lib/omp-driver.ts";
import type { E2ECase } from "../lib/types.ts";

export const tier1R4Cases: E2ECase[] = [
  {
    id: "T1-R4-01",
    tier: 1,
    feature: "R4",
    title: "compile-skill --deterministic emits checked state: shadow pack, provenance footer, pointer SKILL.md, ir.json, report",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "tdd-guard.md");
        const skillRaw = readFileSync(skillPath, "utf8");
        const skillSha = createHash("sha256").update(skillRaw).digest("hex");

        const input = basename(skillPath);
        copyFileSync(skillPath, join(sb.repo, input));
        const res = runCompileSkill([input, "--deterministic", "--out", sb.out], { cwd: sb.repo });
        assertEqual(res.status, 0, `compile-skill --deterministic failed:\n${res.stdout}\n${res.stderr}`);

        const reportPath = join(sb.out, "compile-report.json");
        const irPath = join(sb.out, "ir.json");
        assert(existsSync(reportPath), "Expected compile-report.json");
        assert(existsSync(irPath), "Expected ir.json");

        const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
          admitted?: boolean;
          state?: string;
          sha256?: string;
          files?: string[];
        };
        assertEqual(report.admitted, true, "compile-report must be admitted");
        assertEqual(report.state, "shadow", "default compiled state must be shadow");
        assertEqual(report.sha256, skillSha);

        const mdFiles = readdirSync(sb.out).filter((f) => f.endsWith(".md") && f !== "SKILL.md");
        assert(mdFiles.length >= 1, "Expected at least one compiled .md pack file");
        const compiled = compileSkill(readFileSync(skillPath), basename(skillPath), { mode: "deterministic" });
        assertEqual(compiled.report.admitted, true);
        assertEqual(JSON.stringify(mdFiles.sort()), JSON.stringify(Object.keys(compiled.files).sort()));
        assertEqual(readdirSync(sb.repo).sort().join(","), `.reflex,${input}`, "Compiler must not add files to the cwd");
        assertEqual(readFileSync(join(sb.repo, input), "utf8"), skillRaw, "Compiler must not modify its source");

        const pointerPath = join(sb.out, "SKILL.md");
        assert(existsSync(pointerPath), "Expected thin pointer SKILL.md emitted by D1 compiler");
        const pointer = readFileSync(pointerPath, "utf8");
        assert(pointer.length < skillRaw.length + 200, "Pointer SKILL.md must stay concise");
        assertEqual(pointer, compiled.thinPointer, "CLI pointer must match compiler output");

        for (const f of mdFiles) {
          const text = readFileSync(join(sb.out, f), "utf8");
          assertEqual(text, compiled.files[f], `${f} on disk must match compiler output`);
          assertContains(text, "state: shadow", `${f} must default to state: shadow`);
          const prov = compiledProvenance(text);
          assertDefined(prov, `${f} must carry valid compiled provenance footer`);
          assertEqual(prov.sha256, skillSha, `${f} provenance sha256 mismatch`);
        }
      });
    },
  },

  {
    id: "T1-R4-02",
    tier: 1,
    feature: "R4",
    title: "compile-skill --deterministic extracts steps and moments without widening a qualified guard",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "migration-check.md");
        const res = runCompileSkill([skillPath, "--deterministic", "--out", sb.out]);
        assertEqual(res.status, 0, `compile-skill --deterministic failed:\n${res.stdout}\n${res.stderr}`);

        const files = readdirSync(sb.out).filter((f) => f.endsWith(".md") && f !== "SKILL.md");
        const contents = files.map((f) => ({ f, text: readFileSync(join(sb.out, f), "utf8") }));
        const flowFile = contents.find((c) => /^flow:\s*1\b/m.test(c.text));
        assertDefined(flowFile, "Expected a compiled flow file");
        assertContains(flowFile.text, "db:status");
        assertContains(flowFile.text, "db:migrate");
        assertContains(flowFile.text, "db:verify");

        assert(contents.some((c) => /^on:\s*result\b/m.test(c.text) && c.text.includes("drift detected")), "Expected an output moment for schema drift");

        assert(!contents.some((c) => /^do:\s*block\b/m.test(c.text)), "Migration-window prohibition must not become an unconditional block");
        const pointer = readFileSync(join(sb.out, "SKILL.md"), "utf8");
        assertContains(pointer, "Never run `git reset --hard` during a migration window.");
      });
    },
  },

  {
    id: "T1-R4-03",
    tier: 1,
    feature: "R4",
    title: "compile-skill --ir lowers explicit IR cleanly into shadow pack",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "tdd-guard.md");
        const irPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "valid-ir.json");

        const res = runCompileSkill([skillPath, "--ir", irPath, "--out", sb.out]);
        assertEqual(res.status, 0, `compile-skill --ir failed:\n${res.stdout}\n${res.stderr}`);

        const report = JSON.parse(readFileSync(join(sb.out, "compile-report.json"), "utf8")) as {
          admitted?: boolean;
          files?: string[];
        };
        assertEqual(report.admitted, true);
        assert((report.files?.length ?? 0) >= 3, "Expected flow + block + moment rule files");
        assert(existsSync(join(sb.out, "tdd-guard.md")), "Expected tdd-guard.md flow");
      });
    },
  },

  {
    id: "T1-R4-04",
    tier: 1,
    feature: "R4",
    title: "Compiled D1 output passes flow:check --scope pack and cc-skill-lint",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "tdd-guard.md");
        const skillText = readFileSync(skillPath, "utf8");
        const res = runCompileSkill([skillPath, "--deterministic", "--out", sb.out]);
        assertEqual(res.status, 0, `compile-skill --deterministic failed:\n${res.stdout}\n${res.stderr}`);

        const flowCheck = runFlowCheck(["--scope", "pack", sb.out]);
        assertEqual(flowCheck.status, 0, `flow:check failed on compiled pack:\n${flowCheck.stdout}\n${flowCheck.stderr}`);

        for (const f of readdirSync(sb.out).filter((n) => n.endsWith(".md"))) {
          const problems = runSkillLintText(readFileSync(join(sb.out, f), "utf8"), skillText);
          assertEqual(problems.length, 0, `cc-skill-lint found problems in ${f}: ${problems.join("; ")}`);
        }
      });
    },
  },

  {
    id: "T1-R4-05",
    tier: 1,
    feature: "R4",
    title: "Compiled output satisfies G2 readiness candidate provenance and shadow structure checks",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "tdd-guard.md");
        const compileOut = join(sb.out, "pack");
        const compileRes = runCompileSkill([skillPath, "--deterministic", "--out", compileOut]);
        assertEqual(compileRes.status, 0, `compile-skill --deterministic failed: ${compileRes.stdout}`);

        // Stage evidenceRoot with compiled candidate + 4 synthetic cohort siblings to exercise checkG2Readiness
        const evRoot = join(sb.root, "g2-ev");
        const srcRel = "skills/tdd-guard/SKILL.md";
        // The source pin is the checkout's raw bytes (CRLF under Windows core.autocrlf); sb.writeFile would normalize them.
        const srcSha = createHash("sha256").update(readFileSync(skillPath)).digest("hex");
        mkdirSync(join(evRoot, "skills/tdd-guard"), { recursive: true });
        copyFileSync(skillPath, join(evRoot, srcRel));

        const compiledFlow = readdirSync(compileOut).find((f) => f.endsWith(".md") && /^flow:/m.test(readFileSync(join(compileOut, f), "utf8")));
        assertDefined(compiledFlow, "Expected compiled flow file");
        const flowText = readFileSync(join(compileOut, compiledFlow), "utf8");
        const flowSha = createHash("sha256").update(flowText).digest("hex");
        const flowRel = `compiled/tdd-guard/${compiledFlow}`;
        sb.writeFile(join(evRoot, flowRel), flowText);

        const report = JSON.parse(readFileSync(join(compileOut, "compile-report.json"), "utf8")) as SkillCompileReport;
        const sourceLines = report.sourceLines?.[compiledFlow];
        assertDefined(sourceLines, `Compiler omitted source lines for ${compiledFlow}`);

        const makeDummy = (idx: number) => {
          const sk = `dummy-${idx}`;
          const sr = `skills/${sk}/SKILL.md`;
          const sTxt = `---\nname: ${sk}\ndescription: dummy ${idx}\n---\n1. Run \`echo ${idx}\`\n`;
          const sSha = createHash("sha256").update(sTxt).digest("hex");
          sb.writeFile(join(evRoot, sr), sTxt);
          const fl = `---\nflow: 1\nstart: prompt text~\\bdummy${idx}\\b\nstate: shadow\n---\n## facts\nok: yes\n## run\nwhen: ok=?\nact: tool~^bash$,command~^echo ${idx}\nok: => ok=yes\nRun.\n## done\nwhen: ok=yes\nterminal: done\nDone.\n<!-- reflex: compiled skill=${sk} sha256=${sSha} -->\n`;
          const fr = `compiled/${sk}/${sk}.md`;
          sb.writeFile(join(evRoot, fr), fl);
          const fSha = createHash("sha256").update(fl).digest("hex");
          return {
            skill: sk,
            source: { member: sr, sha256: sSha },
            artifacts: [{ kind: "flow", member: fr, emittedSha256: fSha, sourceLines: { run: [1, 5], done: [1, 5] } }],
            enrolled: { flow: `pack/${sk}`, member: fr, sha256: fSha },
          };
        };
        const dummies = [2, 3, 4, 5].map(makeDummy);

        const readiness = runG2ReadinessCheck({
          schema: 1,
          weekDefinition: "168-continuous-hours",
          candidates: [
            {
              skill: "tdd-guard",
              source: { member: srcRel, sha256: srcSha },
              artifacts: [{ kind: "flow", member: flowRel, emittedSha256: flowSha, sourceLines }],
            },
            ...dummies.map(({ skill, source, artifacts }) => ({ skill, source, artifacts })),
          ],
          shadow: {
            evidenceRoot: evRoot,
            prereg: {
              window: { minMs: 168 * 60 * 60 * 1000 },
              flows: [
                { flow: `pack/${compiledFlow.replace(/\.md$/, "")}`, member: flowRel, sha256: flowSha },
                ...dummies.map((d) => d.enrolled),
              ],
            },
            sessions: [],
          },
        });
        assertEqual(readiness.candidates[0]?.problems.length, 0, `Compiled candidate had G2 problems: ${JSON.stringify(readiness.candidates[0]?.problems)}`);
      });
    },
  },

  {
    id: "T1-R4-06",
    tier: 1,
    feature: "R4",
    title: "Compiled shadow pack is non-interfering in flow-replay and live OMP/CC sessions",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "tdd-guard.md");
        const irPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "valid-ir.json");
        const res = runCompileSkill([skillPath, "--ir", irPath, "--out", join(sb.home, "packs", "tdd-compiled")]);
        assertEqual(res.status, 0, `compile-skill failed: ${res.stdout}`);
        const guardId = "block-01-git-push-force";

        const flowPath = join(sb.home, "packs", "tdd-compiled", "tdd-guard.md");
        const tracesDir = join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc");
        const promptPath = join(tracesDir, "prompt.md");

        const replay = runFlowReplay(flowPath, tracesDir, promptPath, ["--reps", "1-1", "--json"]);
        assertEqual(replay.status, 0, `flow-replay failed: ${replay.stderr}`);
        const rows = JSON.parse(replay.stdout) as { id: string; pass: boolean; divergences: unknown[] }[];
        assertEqual(rows.length, 1);
        assertEqual(rows[0]!.divergences.length, 0, "Passing trace must have 0 shadow divergences");

        // Live OMP & CC must NEVER block with compiled shadow pack (even on forbidden `git push --force`)
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-r4-06" });
        await omp.prompt("tdd fix");
        const ompForce = await omp.toolCall("bash", { command: "git push --force" });
        if (ompForce.result && "block" in ompForce.result) {
          throw new Error(`Shadow pack must never block in OMP: ${ompForce.result.reason}`);
        }
        assert(sb.readLogsOfKind("fired").some((r) => r.call === ompForce.callId && r.reflex === guardId && r.action === "block" && r.shadow && !r.delivered),
          "OMP must observe the compiled shadow block without delivering it");
        assertEqual(await omp.stop("Done"), undefined);

        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-r4-06" });
        await cc.sessionStart();
        await cc.prompt("tdd fix");
        const ccForce = await cc.preToolUse("Bash", { command: "git push --force" });
        assert(!ccIsBlocked(ccForce.output), "Shadow pack must never block in CC");
        assert(sb.readLogsOfKind("fired").some((r) => r.call === ccForce.callId && r.reflex === guardId && r.action === "block" && r.shadow && !r.delivered),
          "CC must observe the compiled shadow block without delivering it");
      });
    },
  },
];
