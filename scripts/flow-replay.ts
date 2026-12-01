// Offline flow replay CLI wrapper over src/tune/replay.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
 createReplayRuleEvaluator,
 loadPackArtifacts,
 newReplayRefusal,
 readPackArtifacts,
 replay,
 replayPack,
 replayResults,
 shadowActiveFlows,
 shadowFlowText,
 summarize,
 type Divergence,
 type LoadedPack,
 type PackArtifact,
 type Replay,
 type ReplayOptions,
 type RunRow,
} from "../src/tune/replay.ts";

export {
 createReplayRuleEvaluator,
 loadPackArtifacts,
 newReplayRefusal,
 readPackArtifacts,
 replay,
 replayPack,
 replayResults,
 shadowActiveFlows,
 shadowFlowText,
 summarize,
 type Divergence,
 type LoadedPack,
 type PackArtifact,
 type Replay,
 type ReplayOptions,
 type RunRow,
};

if (import.meta.main) {
 const argv = process.argv.slice(2);
 const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
 const [flowPath, dir] = argv;
 if (!flowPath || !dir) { console.error("usage: flow-replay <flow-or-pack-dir> <results-dir> [--task t] [--arms a,b] [--reps 1-10] [--prompt file] [--json]"); process.exit(64); }
 const task = opt("--task");
 const arms = opt("--arms")?.split(",");
 const [lo, hi] = (opt("--reps") ?? "1-1000").split("-").map(Number);
 let fallback: string | undefined;
 const prompt = () => fallback ??= readFileSync(opt("--prompt") ?? join(flowPath, "..", "..", "prompt.md"), "utf8").trim();
 const rs = replayResults(flowPath, prompt, dir, (r) => (!task || r.task === task || (!task.includes("@") && r.task.split("@")[0] === task)) && (!arms || arms.includes(r.arm)) && r.rep >= lo! && r.rep <= hi!);
 if (argv.includes("--json")) { console.log(JSON.stringify(rs.map((r) => ({ id: r.run.id, pass: r.run.pass, ...r.replay })), null, 1)); process.exit(0); }
 const byArm = new Map<string, typeof rs>();
 for (const r of rs) byArm.set(r.run.arm, [...(byArm.get(r.run.arm) ?? []), r]);
 for (const [arm, xs] of byArm) {
  const s = summarize(xs);
  console.log(`${arm}: passing ${s.passing}, false-blocked ${s.falseBlocked} (${s.falseBlocks} blocks), reached done ${s.doneOnPass}, live stop rescues ${s.rescues}; failing ${s.failing}, would catch ${s.caught}`);
  const reasons = new Map<string, number>();
  for (const x of xs.filter((x) => x.run.pass)) for (const d of x.replay.divergences) { const k = `${d.step} :: ${d.reason}${d.command ? ` :: ${d.command.split("\n")[0]!.slice(0, 70)}` : ""}`; reasons.set(k, (reasons.get(k) ?? 0) + 1); }
  for (const [k, n] of [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`   ${n}× ${k}`);
 }
}
