import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { settingsSnippet } from "../../../src/claude-code/cli.ts";
import { assert, assertContains, assertDefined, assertEqual } from "../lib/assert.ts";
import { CCSessionDriver, ccAdditionalContext, ccBlockReason, ccIsAsk, ccIsBlocked } from "../lib/cc-driver.ts";
import {
  pickTunedFlowPath,
  runCompileSkill,
  runFlowCheck,
  runFlowReplay,
  runG2ReadinessCheck,
  runRecursiveTune,
  runSkillLintText,
} from "../lib/cli-driver.ts";
import { startOmpDriver } from "../lib/omp-driver.ts";
import { SkipError, type E2ECase } from "../lib/types.ts";

export const tier4Cases: E2ECase[] = [
  // T4-01: Full-stack feature TDD + verification latch + ttl: 4t checkpoint + when: flow: guard (OMP)
  {
    id: "T4-01",
    tier: 4,
    feature: "CROSS",
    title: "Scenario: Full-stack feature TDD + verification latch + ttl: 4t checkpoint + when: flow: guard (OMP)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "fs-tdd",
          "tdd-verify-ttl.md",
          `---
flow: 1
start: prompt text~\\bfix-feature\\b
ttl: 4t
---
## facts
red: seen
edited: yes
green: seen

## red_step
when: red=?, green=?
act: tool~^bash$,command~^pnpm test\\b
fail: tool~^bash$,command~^pnpm test,text~FAIL => red=seen
ok: tool~^bash$,command~^pnpm test,text~PASS => green=seen
Run \`pnpm test\` to confirm failing baseline first.

## implement
when: red=seen, edited=?, green=?
act: tool~^(?:edit|write)$,path~^src/
ok: => edited=yes
Implement the fix under src/.

## green_step
when: red=seen, edited=yes, green=?
act: tool~^bash$,command~^pnpm test\\b
ok: tool~^bash$,command~^pnpm test,text~PASS => green=seen
Re-run \`pnpm test\` to verify passing latch.

## ready
when: green=seen
terminal: wait
owner: feature-author
Verification checkpoint active for 4 tool calls.
`,
        );
        sb.writePackFile(
          "fs-tdd",
          "block-commit-unverified.md",
          `---
on: tool
match: tool~^bash$,command~^git commit\\b
when: !flow:pack/tdd-verify-ttl#ready,flow:pack/tdd-verify-ttl
do: block
---
Commit blocked until verification checkpoint is green.
`,
        );

        const check = runFlowCheck(["--scope", "pack", join(sb.home, "packs", "fs-tdd")]);
        assertEqual(check.status, 0, `fs-tdd flow-check failed: ${check.stdout}\n${check.stderr}`);

        // --- Positive enforcement + TTL expiry ---
        const ompFail = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t4-01-enforce" });
        await ompFail.prompt("fix-feature");

        // Premature commit blocked by when: flow rule
        const earlyCommit = await ompFail.toolCall("bash", { command: "git commit -m wip" });
        assertDefined(earlyCommit.result);
        assert("block" in earlyCommit.result && earlyCommit.result.block === true);
        assertContains(earlyCommit.result.reason, "Commit blocked until verification checkpoint is green.");

        // Red fail -> implement -> green pass
        const red = await ompFail.toolCall("bash", { command: "pnpm test" });
        await ompFail.toolResult("bash", { command: "pnpm test" }, "1 FAIL", { toolCallId: red.callId, isError: true });
        await ompFail.turnStart();

        const edit = await ompFail.toolCall("edit", { path: "src/feature.ts", content: "export const f = 1;" });
        await ompFail.toolResult("edit", { path: "src/feature.ts" }, "ok", { toolCallId: edit.callId });
        await ompFail.turnStart();

        const green = await ompFail.toolCall("bash", { command: "pnpm test" });
        await ompFail.toolResult("bash", { command: "pnpm test" }, "5 PASS", { toolCallId: green.callId, isError: false });
        await ompFail.turnStart();

        // Within ttl: 4t (calls +1, +2, +3): commit is ALLOWED
        for (const call of [1, 2, 3]) {
          const commit = await ompFail.toolCall("bash", { command: "git commit -m feat" });
          assert(!commit.result || !("block" in commit.result), `Commit at call +${call} must be allowed`);
        }

        // Call +4 expires ttl: 4t -> green resets to ? -> commit is blocked again!
        const expiredCommit = await ompFail.toolCall("bash", { command: "git commit -m stale" });
        assertDefined(expiredCommit.result);
        assert("block" in expiredCommit.result && expiredCommit.result.block === true, "ttl: 4t must expire on 4th tool call");

        // --- Valid-run guard-rail safety (0 false blocks) ---
        const ompClean = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t4-01-clean" });
        await ompClean.prompt("fix-feature");
        const r1 = await ompClean.toolCall("bash", { command: "pnpm test" });
        assert(!r1.result || !("block" in r1.result));
        await ompClean.toolResult("bash", { command: "pnpm test" }, "1 FAIL", { toolCallId: r1.callId, isError: true });
        await ompClean.turnStart();

        const r2 = await ompClean.toolCall("edit", { path: "src/clean.ts", content: "export const c = 1;" });
        assert(!r2.result || !("block" in r2.result));
        await ompClean.toolResult("edit", { path: "src/clean.ts" }, "ok", { toolCallId: r2.callId });
        await ompClean.turnStart();

        const r3 = await ompClean.toolCall("bash", { command: "pnpm test" });
        assert(!r3.result || !("block" in r3.result));
        await ompClean.toolResult("bash", { command: "pnpm test" }, "2 PASS", { toolCallId: r3.callId, isError: false });
        await ompClean.turnStart();

        const r4 = await ompClean.toolCall("bash", { command: "git commit -m clean" });
        assert(!r4.result || !("block" in r4.result));
        assertEqual(await ompClean.stop("Done"), undefined, "Valid run must finish with 0 false blocks");

        // --- Inactive flow guard: commit without fix-feature prompt must NOT block ---
        const ompInactive = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t4-01-inactive" });
        await ompInactive.prompt("explain the codebase");
        const inactiveCommit = await ompInactive.toolCall("bash", { command: 'git commit -m "feat: ok"' });
        assert(
          !inactiveCommit.result || !("block" in inactiveCommit.result),
          "Commit when tdd-verify-ttl is inactive must not be blocked by block-commit-unverified",
        );
      });
    },
  },

  // T4-02: Database migration & PR/release subroutine gate (Claude Code)
  {
    id: "T4-02",
    tier: 4,
    feature: "CROSS",
    title: "Scenario: Database migration & PR/release start: parent subroutine gate (Claude Code)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "db-rel",
          "pr-gate.md",
          `---
flow: 1
start: parent
---
## facts
ci: pass | fail

## check_ci
when: ci=?
act: tool~^bash$,command~^gh pr checks\\b
ok: text~\\bPASS\\b => ci=pass
ok: text~\\bFAIL\\b => ci=fail
Check PR CI status.

## ready
when: ci=pass
terminal: done
CI checks passed.

## escalated
when: ci=fail
terminal: user
owner: release-owner
CI failed; release owner must review.
`,
        );
        sb.writePackFile(
          "db-rel",
          "mig-release.md",
          `---
flow: 1
start: tool tool~^(?:edit|write)$,path~^migrations/
---
## facts
db_ok: yes

## db_verify
when: db_ok=?
act: tool~^bash$,command~^pnpm db:verify\\b
ok: => db_ok=yes
Run \`pnpm db:verify\` after editing migrations.

## pr_sub
when: db_ok=yes, pr-gate=?
run: pack/pr-gate
Run PR release subroutine.

## done
when: pr-gate=done
terminal: done
Migration and PR checks complete.

## blocked_user
when: pr-gate=user
terminal: user
owner: release-owner
Escalated to release owner.
`,
        );
        sb.writePackFile(
          "db-rel",
          "block-mig-commit.md",
          `---
on: tool
match: tool~^bash$,command~^git commit\\b
when: flow:pack/mig-release#db_verify
do: block
---
Cannot commit migration before pnpm db:verify.
`,
        );
        sb.writePackFile(
          "db-rel",
          "ask-mig-push.md",
          `---
on: tool
match: tool~^bash$,command~^git push\\b
when: flow:pack/mig-release
do: ask
---
Confirm pushing database migration branch?
`,
        );

        const check = runFlowCheck(["--scope", "pack", join(sb.home, "packs", "db-rel")]);
        assertEqual(check.status, 0, `db-rel flow-check failed: ${check.stdout}\n${check.stderr}`);

        // --- Positive enforcement (block, ask, escalation to release-owner) ---
        const ccEnf = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-t4-02-enf" });
        await ccEnf.sessionStart();
        await ccEnf.preToolUse("Edit", { file_path: "migrations/002.sql", new_string: "ALTER TABLE users ADD COLUMN role TEXT;" });

        const earlyCommit = await ccEnf.preToolUse("Bash", { command: "git commit -m mig" });
        assert(ccIsBlocked(earlyCommit.output), "CC must block commit during #db_verify");
        assertContains(ccBlockReason(earlyCommit.output) ?? "", "Cannot commit migration before pnpm db:verify.");

        const pushAsk = await ccEnf.preToolUse("Bash", { command: "git push origin feat" });
        assert(ccIsAsk(pushAsk.output), "CC must ask before pushing while mig-release is active");

        const dbv = await ccEnf.preToolUse("Bash", { command: "pnpm db:verify" });
        await ccEnf.postToolUse("Bash", { command: "pnpm db:verify" }, { stdout: "verified", stderr: "" }, { toolUseId: dbv.callId });
        await ccEnf.postToolBatch();
        assert(
          ccEnf.lastProjection?.snapshots[0]?.stack?.frames.some((f) => f.key === "pack/pr-gate"),
          "pr-gate start: parent subroutine must push onto stack after db_verify",
        );

        const prFail = await ccEnf.preToolUse("Bash", { command: "gh pr checks" });
        await ccEnf.postToolUse("Bash", { command: "gh pr checks" }, { stdout: "FAIL", stderr: "" }, { toolUseId: prFail.callId });
        await ccEnf.postToolBatch();
        assertEqual(
          ccEnf.lastProjection?.snapshots[0]?.stack?.yieldOwner?.owner,
          "release-owner",
          "Escalated pr-gate/mig-release must yield to release-owner",
        );
        assertEqual(ccEnf.lastProjection?.snapshots[0]?.stack?.yieldOwner?.terminal, "user");
        assert(
          sb.readLogsOfKind("flow").some((r) => r.flow === "pack/pr-gate" && r.event === "done" && r.terminal === "user"),
          "Flow log must record pack/pr-gate reaching terminal: user",
        );
        // user terminal yields stop cleanly with owner: release-owner
        assertEqual(await ccEnf.stop("Escalated"), undefined);

        // --- Valid-run safety (0 false blocks when following db:verify + PASS) ---
        const ccValid = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-t4-02-ok" });
        await ccValid.sessionStart();
        const e1 = await ccValid.preToolUse("Edit", { file_path: "src/app.ts", new_string: "const x = 1;" });
        assert(!ccIsBlocked(e1.output), "Unrelated src/ edit must not start migration flow");
        assertEqual(ccValid.lastProjection?.snapshots.length ?? 0, 0, "Unrelated src/ edit must leave 0 active snapshots");
        assertEqual(ccAdditionalContext(e1.output), undefined, "Unrelated src/ edit must not inject migration step text");

        const eMig = await ccValid.preToolUse("Edit", { file_path: "migrations/003.sql", new_string: "SELECT 1;" });
        assert(!ccIsBlocked(eMig.output));
        await ccValid.postToolUse("Edit", { file_path: "migrations/003.sql" }, { filePath: "migrations/003.sql" }, { toolUseId: eMig.callId });
        await ccValid.postToolBatch();

        const v1 = await ccValid.preToolUse("Bash", { command: "pnpm db:verify" });
        assert(!ccIsBlocked(v1.output));
        await ccValid.postToolUse("Bash", { command: "pnpm db:verify" }, { stdout: "ok", stderr: "" }, { toolUseId: v1.callId });
        await ccValid.postToolBatch();

        const prPass = await ccValid.preToolUse("Bash", { command: "gh pr checks" });
        assert(!ccIsBlocked(prPass.output));
        await ccValid.postToolUse("Bash", { command: "gh pr checks" }, { stdout: "PASS", stderr: "" }, { toolUseId: prPass.callId });
        await ccValid.postToolBatch();

        // After mig-release reaches done (inactive), commit and push must neither block nor ask
        const postDoneCommit = await ccValid.preToolUse("Bash", { command: 'git commit -m "chore: mig"' });
        assert(!ccIsBlocked(postDoneCommit.output), "Commit after mig-release done must not be blocked");
        const postDonePush = await ccValid.preToolUse("Bash", { command: "git push origin feat" });
        assert(!ccIsBlocked(postDonePush.output), "Push after mig-release done must not be blocked");
        assert(!ccIsAsk(postDonePush.output), "Push after mig-release done must not be asked");

        assertEqual(await ccValid.stop("Migration complete"), undefined, "Valid migration + PR run must complete with 0 false blocks");
      });
    },
  },

  // T4-03: Multi-subagent fleet: read-write bound rail + read-only worker isolation (OMP & CC)
  {
    id: "T4-03",
    tier: 4,
    feature: "CROSS",
    title: "Scenario: Multi-subagent fleet: read-write bound rail + read-only worker isolation (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile(
          "fleet",
          "outside-guard.md",
          `---
on: tool
match: outside~(?:^|\\n)(?:edit|write|bash)\\b
do: block
---
Out-of-bounds action blocked by subagent bind policy.
`,
        );
        sb.writePackFile(
          "fleet",
          "rw-worker-rail.md",
          `---
flow: 1
start: parent
---
## facts
tested: yes
## verify
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
RW worker: run \`pnpm test\`.
## done
when: tested=yes
terminal: done
Done.
`,
        );
        sb.writePackFile(
          "fleet",
          "rw-block-commit.md",
          `---
on: tool
match: tool~^bash$,command~^git commit\\b
when: sub,flow:pack/rw-worker-rail#verify
do: block
---
Worker cannot commit before inherited verification rail passes.
`,
        );
        sb.writePackFile(
          "fleet",
          "cc-sub-rail.md",
          `---
flow: 1
start: tool tool~^write$,path~^src/cc/
when: sub
---
## facts
tested: yes
## verify
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
CC worker: run \`pnpm test\`.
## done
when: tested=yes
terminal: done
Done.
`,
        );

        const parent = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-team-parent" });
        const parentBefore = JSON.stringify(parent.flowSnapshots());

        // Worker A (RW bound to src/ + flow=pack/rw-worker-rail)
        const rwWorker = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-team-rw",
          agent: { kind: "sub", id: "RWWorker", name: "task", depth: 1, parentId: "omp-team-parent" },
          branch: [{ type: "session_init", task: `Edit src/ only.\nreflex-bind: write=${sb.repo}/src; flow=pack/rw-worker-rail` }],
        });
        // Positive enforcement: write outside src/ blocked, commit before verify blocked
        const badWrite = await rwWorker.toolCall("write", { path: "docs/secret.md", content: "nope" });
        assertDefined(badWrite.result);
        assert("block" in badWrite.result && badWrite.result.block === true);
        assertContains(badWrite.result.reason, "Out-of-bounds action blocked");

        const badCommit = await rwWorker.toolCall("bash", { command: "git commit -m premature" });
        assertDefined(badCommit.result);
        assert("block" in badCommit.result && badCommit.result.block === true);
        assertContains(badCommit.result.reason, "Worker cannot commit before inherited verification rail passes.");

        // Valid-run safety for RW worker: write inside src/ + pnpm test -> done
        const goodWrite = await rwWorker.toolCall("write", { path: "src/mod.ts", content: "export const m = 1;" });
        assert(!goodWrite.result || !("block" in goodWrite.result), "Write inside bound src/ must succeed");
        const rwTest = await rwWorker.toolCall("bash", { command: "pnpm test" });
        await rwWorker.toolResult("bash", { command: "pnpm test" }, "ok", { toolCallId: rwTest.callId });
        await rwWorker.turnStart();
        const goodCommit = await rwWorker.toolCall("bash", { command: "git commit -m ok" });
        assert(!goodCommit.result || !("block" in goodCommit.result), "Commit after inherited rail done must succeed");

        // Worker B (read-only write=none): blocks write & bash, allows read
        const roWorker = await startOmpDriver({
          cwd: sb.repo,
          home: sb.home,
          sessionId: "omp-team-ro",
          agent: { kind: "sub", id: "ROWorker", name: "task", depth: 1, parentId: "omp-team-parent" },
          branch: [{ type: "session_init", task: "Inspect codebase.\nreflex-bind: write=none" }],
        });
        const roWrite = (await roWorker.toolCall("write", { path: "src/ro.ts", content: "x" })).result;
        const roBash = (await roWorker.toolCall("bash", { command: "rm -rf ." })).result;
        assert(roWrite && "block" in roWrite && roWrite.block === true, "Read-only worker must block write");
        assert(roBash && "block" in roBash && roBash.block === true, "Read-only worker must block bash");
        assertEqual((await roWorker.toolCall("read", { path: "src/mod.ts" })).result, undefined, "Read-only worker allows read");

        // Parent remains completely isolated
        assertEqual(JSON.stringify(parent.flowSnapshots()), parentBefore);

        // CC fleet isolation: cc-w1 vs cc-w2 vs main
        const cc = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-team" });
        await cc.sessionStart();
        await cc.sessionStart({ agentId: "cc-w1" });
        await cc.sessionStart({ agentId: "cc-w2" });
        const w1 = await cc.preToolUse("Write", { file_path: "src/cc/a.ts", content: "1" }, { agentId: "cc-w1" });
        await cc.postToolUse("Write", { file_path: "src/cc/a.ts" }, { filePath: "src/cc/a.ts" }, { toolUseId: w1.callId, agentId: "cc-w1" });
        await cc.postToolBatch({ agentId: "cc-w1" });

        assertEqual(cc.lastProjection?.snapshots.length, 1, "cc-w1 should have active subagent flow");
        await cc.preToolUse("Read", { file_path: "src/a.ts" }, { agentId: "cc-w2" });
        assertEqual(cc.lastProjection?.snapshots.length ?? 0, 0, "cc-w2 must not see cc-w1 flow");
        await cc.preToolUse("Read", { file_path: "src/a.ts" });
        assertEqual(cc.lastProjection?.snapshots.length ?? 0, 0, "Main CC session must not see subagent flow");
      });
    },
  },

  // T4-04: D1 skill-to-flow migration & shadow safety pipeline
  {
    id: "T4-04",
    tier: 4,
    feature: "CROSS",
    title: "Scenario: D1 skill-to-flow migration & shadow safety pipeline (lint + G2 + replay + live shadow)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const skillPath = join(ctx.repoRoot, "test", "e2e", "fixtures", "skills", "tdd-guard.md");
        const skillText = readFileSync(skillPath, "utf8");
        const skillSha = createHash("sha256").update(skillText).digest("hex");
        const packOut = join(sb.home, "packs", "compiled-tdd");

        const comp = runCompileSkill([skillPath, "--deterministic", "--out", packOut]);
        assertEqual(comp.status, 0, `compile-skill --deterministic failed: ${comp.stdout}\n${comp.stderr}`);

        const check = runFlowCheck(["--scope", "pack", packOut]);
        assertEqual(check.status, 0, `flow:check failed: ${check.stdout}\n${check.stderr}`);

        for (const f of readdirSync(packOut).filter((n) => n.endsWith(".md"))) {
          const probs = runSkillLintText(readFileSync(join(packOut, f), "utf8"), skillText);
          assertEqual(probs.length, 0, `cc-skill-lint problems in ${f}: ${probs.join("; ")}`);
        }

        const flowName = readdirSync(packOut).find((f) => f.endsWith(".md") && /^flow:/m.test(readFileSync(join(packOut, f), "utf8")));
        assertDefined(flowName);
        const flowText = readFileSync(join(packOut, flowName), "utf8");
        const flowSha = createHash("sha256").update(flowText).digest("hex");

        // G2 candidate check
        const evRoot = join(sb.root, "g2");
        // Raw source bytes (CRLF under Windows core.autocrlf): skillSha pins them, and sb.writeFile would normalize them.
        mkdirSync(join(evRoot, "skills/tdd-guard"), { recursive: true });
        writeFileSync(join(evRoot, "skills/tdd-guard/SKILL.md"), skillText);
        sb.writeFile(join(evRoot, `compiled/tdd-guard/${flowName}`), flowText);
        const steps = [...flowText.matchAll(/^##\s+(?!facts\b|never\b)(\S+)/gm)].map((m) => m[1]!);
        const sourceLines: Record<string, [number, number]> = {};
        for (const s of steps) sourceLines[s] = [1, 12];
        const g2 = runG2ReadinessCheck({
          schema: 1,
          weekDefinition: "168-continuous-hours",
          candidates: [
            {
              skill: "tdd-guard",
              source: { member: "skills/tdd-guard/SKILL.md", sha256: skillSha },
              artifacts: [{ kind: "flow", member: `compiled/tdd-guard/${flowName}`, emittedSha256: flowSha, sourceLines }],
            },
          ],
          shadow: { evidenceRoot: evRoot, prereg: { window: { minMs: 168 * 3600 * 1000 }, flows: [] }, sessions: [] },
        });
        assertEqual(g2.candidates[0]?.problems.length, 0, `G2 candidate check failed: ${JSON.stringify(g2.candidates[0]?.problems)}`);

        // Shadow replay on valid (0 false blocks) AND failing (divergence caught) traces
        const tracesDir = join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc");
        const replay = runFlowReplay(join(packOut, flowName), tracesDir, join(tracesDir, "prompt.md"), ["--json"]);
        assertEqual(replay.status, 0);
        const rows = JSON.parse(replay.stdout) as { id: string; divergences: unknown[] }[];
        const pass1 = rows.find((r) => r.id === "cc-pass-1");
        const fail1 = rows.find((r) => r.id === "cc-fail-1");
        assertDefined(pass1);
        assertDefined(fail1);
        assertEqual(pass1.divergences.length, 0, "Shadow replay must produce 0 false blocks on cc-pass-1");
        assert(fail1.divergences.length > 0, "Shadow replay must catch divergence on cc-fail-1");

        // Live shadow execution never blocks
        const omp = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-t4-04" });
        await omp.prompt("tdd");
        assertEqual((await omp.toolCall("bash", { command: "git push --force" })).result, undefined, "Shadow pack must never block live");
      });
    },
  },

  // T4-05: Quarantine / tool-freeze latch recovery workflow + real shipped packs execution
  {
    id: "T4-05",
    tier: 4,
    feature: "CROSS",
    title: "Scenario: Shipped packs/ validation & execution + quarantine / tool-freeze latch recovery (OMP & CC)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        // Copy real shipped packs/ and run global flow:check + live OMP/CC rule execution
        const copied = sb.copyShippedPacks();
        assert(copied.length >= 5, "Expected shipped packs copied into sandbox");
        const shippedCheck = runFlowCheck(["--scope", "pack", ...copied]);
        assertEqual(shippedCheck.status, 0, `Shipped packs flow:check failed:\n${shippedCheck.stdout}\n${shippedCheck.stderr}`);

        sb.writeRepoFile("package.json", '{"name":"e2e-app"}\n');

        // Exercise shipped git-safety & node-pnpm in OMP & CC (positive block + valid-run non-blocking)
        const ompShip = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-shipped-t4-05" });
        const forcePush = await ompShip.toolCall("bash", { command: "git push --force origin main" });
        assertDefined(forcePush.result);
        assert("block" in forcePush.result && forcePush.result.block === true, "Shipped git-safety must block force-push to main");
        const npmInstall = await ompShip.toolCall("bash", { command: "npm install lodash" });
        assertDefined(npmInstall.result);
        assert("block" in npmInstall.result && npmInstall.result.block === true, "Shipped node-pnpm must block npm install");
        const validPnpm = await ompShip.toolCall("bash", { command: "pnpm test" });
        assert(!validPnpm.result || !("block" in validPnpm.result), "Valid pnpm test must have 0 false blocks under shipped packs");

        // Quarantine / tool-freeze latch recovery workflow
        sb.writePackFile(
          "quarantine-e2e",
          "q-latch.md",
          `---
flow: 1
start: result tool~^bash$,text~QUARANTINE_ERR
---
## facts
diagnosed: yes

## frozen
when: diagnosed=?
act: tool~^bash$,command~^pnpm diagnose\\b
ok: => diagnosed=yes
Quarantine active: writes frozen; read-only tools and \`pnpm diagnose\` allowed.

## done
when: diagnosed=yes
terminal: done
Quarantine lifted.
`,
        );
        sb.writePackFile(
          "quarantine-e2e",
          "q-freeze.md",
          `---
on: tool
match: tool~^(?:edit|write)$
when: flow:pack/q-latch#frozen
do: block
---
Writes frozen during quarantine.
`,
        );

        // Positive enforcement + recovery (OMP & CC)
        const ompQ = await startOmpDriver({ cwd: sb.repo, home: sb.home, sessionId: "omp-q-t4-05" });
        const failCall = await ompQ.toolCall("bash", { command: "pnpm check" });
        await ompQ.toolResult("bash", { command: "pnpm check" }, "QUARANTINE_ERR", { toolCallId: failCall.callId, isError: true });
        await ompQ.turnStart();

        const frozenEdit = await ompQ.toolCall("edit", { path: "src/a.ts", content: "1" });
        assertDefined(frozenEdit.result);
        assert("block" in frozenEdit.result && frozenEdit.result.block === true);
        assertContains(frozenEdit.result.reason, "Writes frozen during quarantine.");

        const ro = await ompQ.toolCall("read", { path: "src/a.ts" });
        assert(!ro.result || !("block" in ro.result), "Read must stay allowed during quarantine");
        await ompQ.toolResult("read", { path: "src/a.ts" }, "ok", { toolCallId: ro.callId });
        await ompQ.turnStart();

        const diag = await ompQ.toolCall("bash", { command: "pnpm diagnose" });
        await ompQ.toolResult("bash", { command: "pnpm diagnose" }, "healthy", { toolCallId: diag.callId });
        await ompQ.turnStart();

        const unfrozen = await ompQ.toolCall("edit", { path: "src/a.ts", content: "2" });
        assert(!unfrozen.result || !("block" in unfrozen.result), "Edit must succeed after quarantine cleared");

        // CC quarantine + recovery
        const ccQ = new CCSessionDriver({ home: sb.home, cwd: sb.repo, sessionId: "cc-q-t4-05" });
        await ccQ.sessionStart();
        const ccFail = await ccQ.preToolUse("Bash", { command: "pnpm check" });
        await ccQ.postToolUseFailure("Bash", { command: "pnpm check" }, "QUARANTINE_ERR", { toolUseId: ccFail.callId });
        await ccQ.postToolBatch();
        assert(ccIsBlocked((await ccQ.preToolUse("Edit", { file_path: "src/a.ts", new_string: "1" })).output));
        const ccDiag = await ccQ.preToolUse("Bash", { command: "pnpm diagnose" });
        await ccQ.postToolUse("Bash", { command: "pnpm diagnose" }, { stdout: "healthy", stderr: "" }, { toolUseId: ccDiag.callId });
        await ccQ.postToolBatch();
        assert(!ccIsBlocked((await ccQ.preToolUse("Edit", { file_path: "src/a.ts", new_string: "2" })).output));
      });
    },
  },

  // T4-06: Multi-iteration recursive feedback & tuning loop (R6)
  {
    id: "T4-06",
    tier: 4,
    feature: "CROSS",
    title: "Scenario: Multi-iteration recursive feedback & tuning loop diagnoses gap, improves, and passes replay",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "r6-scen",
          "tdd-strict.md",
          `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
mode: check | skip
tested: yes
committed: yes
checked: yes

## test_step
when: tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run \`pnpm test\`.

## commit_step
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit fix.

## status_step
when: committed=yes, mode=check, checked=?
act: tool~^bash$,command~^git status\\b
ok: => checked=yes
Check git status.

## done
when: committed=yes
terminal: done
Done.
`,
        );

        const tracesDir = join(sb.sessions, "cc-loop");
        cpSync(join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc"), tracesDir, { recursive: true });
        writeFileSync(
          join(tracesDir, "results.jsonl"),
          readFileSync(join(tracesDir, "results.jsonl"), "utf8") +
            `${JSON.stringify({ id: "cc-pass-3", task: "tdd-guard", arm: "base", rep: 4, pass: true, prompt: "Implement the tdd fix and commit." })}\n`,
        );
        cpSync(join(tracesDir, "runs", "cc-pass-2.jsonl"), join(tracesDir, "runs", "cc-pass-3.jsonl"));

        const res = runRecursiveTune([
          "--offline",
          "--flow",
          flowPath,
          "--runs",
          tracesDir,
          "--prompt",
          join(tracesDir, "prompt.md"),
          "--iterations",
          "3",
          "--out",
          sb.out,
          "--json",
        ]);
        assertEqual(res.status, 0, `recursive-tune failed:\n${res.stdout}\n${res.stderr}`);

        const rawReport = res.stdout;
        assert(rawReport.trim().startsWith("{"), "recursive-tune --json did not emit a JSON report");
        const report = JSON.parse(rawReport) as {
          iterations?: { iteration: number; falseBlocks?: number; passingFalseBlocked?: number }[];
        };
        assertDefined(report.iterations);
        assert(report.iterations.length >= 2, "Expected >= 2 tuning iterations");
        const firstFb = report.iterations[0]!.falseBlocks ?? report.iterations[0]!.passingFalseBlocked ?? 0;
        const lastFb = report.iterations.at(-1)!.falseBlocks ?? report.iterations.at(-1)!.passingFalseBlocked;
        assertDefined(lastFb, "Final iteration omitted its false-block count");
        assert(firstFb > 0, "Iteration 1 must diagnose initial false blocks on noisy passing runs");
        assert(lastFb < firstFb, `Final iteration must improve (${firstFb} -> ${lastFb})`);

        const tunedFlowPath = pickTunedFlowPath(sb.out, flowPath, report as Record<string, unknown>);
        assertDefined(tunedFlowPath, "Expected tuned flow .md emitted to --out");

        const replay = runFlowReplay(tunedFlowPath, tracesDir, join(tracesDir, "prompt.md"), ["--json"]);
        assertEqual(replay.status, 0);
        const rows = JSON.parse(replay.stdout) as { id: string; divergences: unknown[] }[];
        for (const id of ["cc-pass-1", "cc-pass-2", "cc-pass-3"]) {
          const r = rows.find((x) => x.id === id);
          assertDefined(r, `Missing replay row for ${id}`);
          assertEqual(r.divergences.length, 0, `Tuned flow must have 0 false blocks on ${id}`);
        }
        const failRow = rows.find((x) => x.id === "cc-fail-1");
        assertDefined(failRow);
        assert(failRow.divergences.length > 0, "Tuned flow must still catch cc-fail-1");
      });
    },
  },

  // T4-07: Gated live host smoke (--live)
  {
    id: "T4-07",
    tier: 4,
    feature: "CROSS",
    title: "Live Claude Code initialization loads the isolated Reflex pack without a model call",
    run: async (ctx) => {
      if (!ctx.live) {
        throw new SkipError("Live host smoke skipped (pass --live to run)");
      }
      const claude = Bun.which("claude");
      if (!claude) throw new SkipError("Claude CLI unavailable in environment");
      await ctx.withSandbox(async (sb) => {
        sb.writePackFile("live", "probe.md", "---\non: prompt\nmatch: live-probe\ndo: inject\n---\nLoaded.\n");
        const bundle = join(sb.out, "reflex-cc.js");
        const build = Bun.spawnSync([process.execPath, "build", join(ctx.repoRoot, "src", "claude-code", "main.ts"), "--target", "node", "--outfile", bundle]);
        assertEqual(build.exitCode, 0, build.stderr.toString());
        const settings = sb.writeFile("settings.json", settingsSnippet(bundle));
        const session = randomUUID();
        const osHome = join(sb.root, "os-home");
        sb.writeFile(join(osHome, ".claude.json"), "{}\n");
        const run = Bun.spawnSync([claude, "--init-only", "--session-id", session, "--settings", settings, "--setting-sources", "project"], {
          cwd: sb.repo,
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: osHome, USERPROFILE: osHome,
            CLAUDE_CONFIG_DIR: osHome, REFLEX_HOME: sb.home, DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" },
          timeout: 30_000,
        });
        assertEqual(run.exitCode, 0, `Claude Code initialization failed:\n${run.stderr}`);
        const loaded = sb.readLogsOfKind("session").find((row) => row.session === session && row.host === "claude-code");
        assertDefined(loaded, "Claude Code did not invoke the Reflex SessionStart hook");
        assertEqual(loaded.active, 1, "Real host did not load the isolated active probe rule");
        assertEqual(loaded.shadow, 0);
      });
    },
  },
];
