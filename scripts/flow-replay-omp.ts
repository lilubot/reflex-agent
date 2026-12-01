// Offline OMP session replay CLI wrapper over src/tune/replay-omp.ts.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadPackArtifacts, type PackArtifact } from "../src/tune/replay.ts";
import {
 readOmpResultOrder,
 replaySession,
 replaySessionPack,
 shadowFlowText,
 type OmpReplayOptions,
 type RunReplay,
} from "../src/tune/replay-omp.ts";

export {
 readOmpResultOrder,
 replaySession,
 replaySessionPack,
 shadowFlowText,
 type OmpReplayOptions,
 type RunReplay,
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

if (import.meta.main) {
 const [flowPath, dir] = process.argv.slice(2);
 if (!flowPath || !dir) { console.error("usage: flow-replay-omp <flow-or-pack-dir> <sessions-dir> [--json]"); process.exit(64); }
 const packOrFlow: string | PackArtifact[] = statSync(flowPath).isDirectory()
  ? flowPath
  : [{ path: flowPath, content: readFileSync(flowPath, "utf8") }];
 const loaded = loadPackArtifacts(packOrFlow);
 if (loaded.errors.length > 0) throw new Error(`flow: ${loaded.errors.join("\n")}`);
 const runs: (RunReplay & { burst: string; run: string; arm: string; model: string; correct: boolean })[] = [];
 for (const burst of readdirSync(dir).filter((b) => !b.endsWith(".tgz")).sort()) {
  for (const run of readdirSync(join(dir, burst)).sort()) {
   const base = join(dir, burst, run);
   const rows: unknown[] = readFileSync(join(base, "session.jsonl"), "utf8").replace(/^\uFEFF/, "").split("\n").flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });
   const result: unknown = existsSync(join(base, "result.json")) ? JSON.parse(readFileSync(join(base, "result.json"), "utf8")) : {};
   const correct = isObj(result) && isObj(result.score) && result.score.correct === true;
   const resultOrder = readOmpResultOrder(join(base, "session.jsonl"));
   runs.push({ burst, run, arm: run.split(".").pop() ?? "", model: burst[6] ?? "", correct, ...replaySessionPack(packOrFlow, rows, resultOrder) });
  }
 }
 if (process.argv.includes("--json")) { console.log(JSON.stringify(runs, null, 1)); process.exit(0); }
 const mean = (xs: number[]) => (xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)).toFixed(2);
 for (const arm of [...new Set(runs.map((r) => r.arm))]) for (const model of ["g", "m"]) {
  const xs = runs.filter((r) => r.arm === arm && r.model === model);
  if (!xs.length) continue;
  const falseBlocks = xs.filter((r) => r.correct).flatMap((r) => r.divergences.map((d) => `${r.burst}/${r.run}: ${d}`));
  console.log(`${arm} ${model === "g" ? "GLM" : "MiniMax"}: runs ${xs.length}, deliveries/run ${mean(xs.map((r) => r.deliveries))}, multi-step/run ${mean(xs.map((r) => r.multi))}, superseded/run ${mean(xs.map((r) => r.superseded))}, would-blocks on correct runs ${falseBlocks.length}`);
  for (const f of falseBlocks) console.log(`   ${f}`);
 }
}
