import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, assertDefined, assertEqual } from "../lib/assert.ts";
import {
  pickTunedFlowPath,
  runFlowReplay,
  runFlowReplayOmp,
  runFlowTuneSessions,
  runRecursiveTune,
} from "../lib/cli-driver.ts";
import type { E2ECase } from "../lib/types.ts";

export const tier1R6Cases: E2ECase[] = [
  {
    id: "T1-R6-01",
    tier: 1,
    feature: "R6",
    title: "flow-replay supports path, content, and comma-AND FlowMatcher on CC traces",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "r6cc",
          "tdd-path.md",
          `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
edited: yes
tested: yes
committed: yes

## edit_step
when: edited=?
act: tool~^edit$,path~^src/,content~b
ok: => edited=yes
Edit source under src/.

## test_step
when: edited=yes, tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run \`pnpm test\`.

## commit_step
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit verified change.

## done
when: committed=yes
terminal: done
Done.
`,
        );

        const tracesDir = join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc");
        const promptPath = join(tracesDir, "prompt.md");
        const res = runFlowReplay(flowPath, tracesDir, promptPath, ["--json"]);
        assertEqual(res.status, 0, `flow-replay failed:\n${res.stdout}\n${res.stderr}`);

        const rows = JSON.parse(res.stdout) as { id: string; pass: boolean; done: boolean; divergences: unknown[] }[];
        const pass1 = rows.find((r) => r.id === "cc-pass-1");
        const fail1 = rows.find((r) => r.id === "cc-fail-1");
        assertDefined(pass1);
        assertDefined(fail1);
        assertEqual(pass1.divergences.length, 0, "cc-pass-1 should have 0 divergences on comma-AND path+content flow");
        assertEqual(pass1.done, true, "cc-pass-1 should reach done");
        assert(fail1.divergences.length > 0, "cc-fail-1 must be caught (divergence > 0)");
      });
    },
  },

  {
    id: "T1-R6-02",
    tier: 1,
    feature: "R6",
    title: "flow_replay_omp replays OMP traces with path/content and comma-AND FlowMatcher",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "r6omp",
          "tdd-omp.md",
          `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
edited: yes
tested: yes
committed: yes

## edit_step
when: edited=?
act: tool~^edit$,path~^src/,content~fixed
ok: => edited=yes
Edit src/ with fix.

## test_step
when: edited=yes, tested=?
act: tool~^bash$,command~^pnpm test\\b
ok: => tested=yes
Run \`pnpm test\`.

## commit_step
when: tested=yes, committed=?
act: tool~^bash$,command~^git commit\\b
ok: => committed=yes
Commit fix.

## done
when: committed=yes
terminal: done
Done.
`,
        );

        const sessionsDir = join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "omp");
        const res = runFlowReplayOmp(flowPath, sessionsDir, ["--json"]);
        assertEqual(res.status, 0, `flow_replay_omp failed:\n${res.stdout}\n${res.stderr}`);

        const rows = JSON.parse(res.stdout) as { run: string; correct: boolean; done: boolean; divergences: string[] }[];
        const pass1 = rows.find((r) => r.run === "case1.1.base");
        const fail1 = rows.find((r) => r.run === "case1.3.base");
        assertDefined(pass1);
        assertDefined(fail1);
        assertEqual(pass1.divergences.length, 0, `OMP case1.1.base must have 0 divergences with path/content comma-AND, got: ${JSON.stringify(pass1.divergences)}`);
        assertEqual(pass1.done, true, "OMP case1.1.base must reach done");
        assert(fail1.divergences.length > 0, "OMP case1.3.base must report divergence");
      });
    },
  },

  {
    id: "T1-R6-03",
    tier: 1,
    feature: "R6",
    title: "flow-tune --sessions handles comma-AND act: flows and outputs structured proposals",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "tune",
          "tune-flow.md",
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
Inspect git status when requested.

## done
when: committed=yes
terminal: done
Done.
`,
        );

        // Copy OMP sessions and add a 2nd session that hits `git status` out of turn so oot >= 2 triggers an admit proposal
        const sessDir = join(sb.sessions, "omp");
        cpSync(join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "omp"), sessDir, { recursive: true });
        const extraDir = join(sessDir, "burst_g1", "case1.4.base");
        mkdirSync(extraDir, { recursive: true });
        writeFileSync(
          join(extraDir, "session.jsonl"),
          readFileSync(join(sessDir, "burst_g1", "case1.2.base", "session.jsonl"), "utf8"),
        );

        const res = runFlowTuneSessions(sessDir, flowPath, ["--json"]);
        assertEqual(res.status, 0, `flow-tune --sessions failed:\n${res.stdout}\n${res.stderr}`);
        const parsed = JSON.parse(res.stdout) as {
          runs: { id: string; pass: boolean; done: boolean }[];
          proposals: { kind: string; step: string; runs: number; text: string }[];
        };
        assert(parsed.runs.length >= 3, "Expected >= 3 replayed sessions");
        assert(
          parsed.proposals.some((p) => p.kind === "admit" && p.text.includes("git status")),
          `Expected admit proposal for git status, got: ${JSON.stringify(parsed.proposals)}`,
        );
      });
    },
  },

  {
    id: "T1-R6-04",
    tier: 1,
    feature: "R6",
    title: "recursive-tune runs multi-iteration offline loop and produces structured per-iteration feedback report",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "rtune",
          "tdd-tune.md",
          `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
tested: yes
committed: yes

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

## done
when: committed=yes
terminal: done
Done.
`,
        );

        const tracesDir = join(sb.sessions, "cc");
        cpSync(join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc"), tracesDir, { recursive: true });

        const res = runRecursiveTune([
          "--offline",
          "--flow",
          flowPath,
          "--runs",
          tracesDir,
          "--prompt",
          join(tracesDir, "prompt.md"),
          "--iterations",
          "2",
          "--out",
          sb.out,
          "--json",
        ]);
        assertEqual(res.status, 0, `recursive-tune failed:\n${res.stdout}\n${res.stderr}`);

        const reportFiles = readdirSync(sb.out).filter((f) => f.endsWith(".json"));
        assert(reportFiles.length >= 1, "Expected recursive-tune JSON feedback report in --out");
        const reportRaw = res.stdout.trim().startsWith("{")
          ? res.stdout
          : readFileSync(join(sb.out, reportFiles[0]!), "utf8");
        const report = JSON.parse(reportRaw) as {
          iterations?: { iteration: number; falseBlocks?: number; caught?: number }[];
        };
        assertDefined(report.iterations, "Expected iterations array in feedback report");
        assert(report.iterations.length >= 1, "Expected >= 1 recorded iteration");
      });
    },
  },

  {
    id: "T1-R6-05",
    tier: 1,
    feature: "R6",
    title: "recursive-tune demonstrates verified improvement across iterations on noisy passing traces",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        // Flow flags `git status` initially on test_step (matches status_step out-of-turn); 2 passing traces run `git status` before `pnpm test`
        const flowPath = sb.writePackFile(
          "improve",
          "strict-flow.md",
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
Inspect git status when requested.

## done
when: committed=yes
terminal: done
Done.
`,
        );

        const tracesDir = join(sb.sessions, "cc-improve");
        cpSync(join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc"), tracesDir, { recursive: true });
        // Add a second passing run that runs `git status` before `pnpm test` so false blocks >= 2 initially
        const rPath = join(tracesDir, "results.jsonl");
        writeFileSync(
          rPath,
          readFileSync(rPath, "utf8") +
            `${JSON.stringify({ id: "cc-pass-3", task: "tdd-guard", arm: "base", rep: 4, pass: true, prompt: "Implement the tdd fix and commit." })}\n`,
        );
        cpSync(
          join(tracesDir, "runs", "cc-pass-2.jsonl"),
          join(tracesDir, "runs", "cc-pass-3.jsonl"),
        );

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

        const reportFiles = readdirSync(sb.out).filter((f) => f.endsWith(".json"));
        const payload = res.stdout.trim().startsWith("{")
          ? JSON.parse(res.stdout)
          : existsSync(join(sb.out, reportFiles[0] ?? ""))
            ? JSON.parse(readFileSync(join(sb.out, reportFiles[0]!), "utf8"))
            : undefined;
        assertDefined(payload, "Expected structured recursive-tune report");
        const iters = (payload as { iterations?: { falseBlocks?: number; passingFalseBlocked?: number }[] }).iterations;
        assertDefined(iters);
        assert(iters.length >= 2, "Expected >= 2 iterations showing tuning improvement");
        const firstFb = iters[0]!.falseBlocks ?? iters[0]!.passingFalseBlocked ?? 0;
        const lastFb = iters.at(-1)!.falseBlocks ?? iters.at(-1)!.passingFalseBlocked ?? 0;
        assert(firstFb > 0, "Expected initial false blocks on noisy passing runs");
        assert(lastFb < firstFb, `Expected false blocks to strictly improve (${firstFb} -> ${lastFb})`);
      });
    },
  },

  {
    id: "T1-R6-06",
    tier: 1,
    feature: "R6",
    title: "recursive-tune preserves zero false blocks on prior passing traces (non-regression)",
    run: async (ctx) => {
      await ctx.withSandbox(async (sb) => {
        const flowPath = sb.writePackFile(
          "nonreg",
          "tdd-nonreg.md",
          `---
flow: 1
start: prompt text~\\btdd\\b
---
## facts
tested: yes
committed: yes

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

## done
when: committed=yes
terminal: done
Done.
`,
        );

        const tracesDir = join(sb.sessions, "cc-nonreg");
        cpSync(join(ctx.repoRoot, "test", "e2e", "fixtures", "traces", "cc"), tracesDir, { recursive: true });

        const res = runRecursiveTune([
          "--offline",
          "--flow",
          flowPath,
          "--runs",
          tracesDir,
          "--prompt",
          join(tracesDir, "prompt.md"),
          "--iterations",
          "2",
          "--out",
          sb.out,
          "--json",
        ]);
        assertEqual(res.status, 0, `recursive-tune failed:\n${res.stdout}\n${res.stderr}`);

        const reportFiles = readdirSync(sb.out).filter((f) => f.endsWith(".json"));
        assert(reportFiles.length >= 1, "Expected recursive-tune JSON feedback report in --out");
        const reportRaw = res.stdout.trim().startsWith("{")
          ? res.stdout
          : readFileSync(join(sb.out, reportFiles[0]!), "utf8");
        const report = JSON.parse(reportRaw) as {
          iterations?: { falseBlocks?: number; passingFalseBlocked?: number }[];
        };
        assertDefined(report.iterations, "Expected iterations array in feedback report");
        assert(report.iterations.length >= 1, "Expected >= 1 iteration in non-regression report");
        for (const it of report.iterations) {
          const fb = it.falseBlocks ?? it.passingFalseBlocked ?? 0;
          assertEqual(fb, 0, "Passing runs must keep 0 false blocks across tuning iterations");
        }

        const tunedFlowPath = pickTunedFlowPath(sb.out, flowPath, report as Record<string, unknown>);
        assertDefined(tunedFlowPath, "Expected tuned flow .md emitted to --out");
        const replay = runFlowReplay(tunedFlowPath, tracesDir, join(tracesDir, "prompt.md"), ["--reps", "1-1", "--json"]);
        assertEqual(replay.status, 0);
        const rows = JSON.parse(replay.stdout) as { id: string; divergences: unknown[] }[];
        assertEqual(rows[0]!.divergences.length, 0, "Prior passing trace cc-pass-1 must remain divergence-free after tuning");
      });
    },
  },
];
