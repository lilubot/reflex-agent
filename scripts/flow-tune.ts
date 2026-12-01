// Flow tuner CLI wrapper over src/tune/tune.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { compileSkill, segment, writeCompiledMarkdown, type IR } from "../src/compile/compile.ts";
import { readPackArtifacts } from "../src/tune/replay.ts";
import {
 cacheCommands,
 evaluatePack,
 findOmpSessions,
 loadOmpSessions,
 scoreSet,
 tuneOmp,
 tuneOnce,
 type CallSample,
 type OmpProposal,
 type OmpSession,
 type Set_,
} from "../src/tune/tune.ts";
import type { ReflexState } from "../src/types.ts";

export {
 evaluatePack,
 findOmpSessions,
 loadOmpSessions,
 scoreSet,
 tuneOmp,
 tuneOnce,
 type CallSample,
 type OmpProposal,
 type OmpSession,
 type Set_,
};

if (import.meta.main) {
 const argv = process.argv.slice(2);
 const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
 const ompIn = opt("--sessions");
 if (ompIn) {
  const flowPath = opt("--flow");
  const packPath = opt("--pack");
  if (!flowPath && !packPath) { console.error("usage: flow-tune --sessions <dir-or-glob> (--flow <flow.md> | --pack <dir>) [--verdicts v.json] [--json]"); process.exit(64); }
  const sessions = loadOmpSessions(ompIn, opt("--verdicts"));
  if (sessions.length === 0) { console.error(`no sessions found under ${ompIn}`); process.exit(66); }
  const target = readPackArtifacts(packPath ?? flowPath!);
  const { runs, proposals } = tuneOmp(target, sessions);
  if (argv.includes("--json")) console.log(JSON.stringify({ runs, proposals }, null, 1));
  else {
   for (const p of proposals) console.log(p.text);
   console.log(proposals.length === 0 ? "no proposals" : "");
   console.log(`${runs.filter((r) => r.pass).length}/${runs.length} sessions passing (${opt("--verdicts") ? "verdicts file" : "heuristic: flow completed and final assistant message has no \"error\""})`);
  }
  process.exit(0);
 }
 const task = argv[0];
 const dirs = opt("--runs")?.split(",");
 const skillPath = opt("--skill");
 const irPath = opt("--ir");
 if (!task || !dirs || !skillPath || !irPath) { console.error("usage: flow-tune <task> --runs <dir>[,<dir>] --skill <SKILL.md> --ir <ir.json> | flow-tune --sessions <dir-or-glob> (--flow <flow.md> | --pack <dir>) [--verdicts v.json] [--json]  (more: [--prompt f] [--train 1-10] [--holdout 11-20] [--road arms] [--fail arms] [--state shadow|active] [--out dir])"); process.exit(64); }
 const state = (opt("--state") ?? "shadow") as ReflexState;
 if (state !== "shadow" && state !== "active") { console.error(`invalid --state "${state}" (expected shadow or active)`); process.exit(64); }
 const skill = readFileSync(skillPath, "utf8");
 const { name } = segment(skill);
 const promptOpt = opt("--prompt");
 const siblingPrompt = join(dirname(skillPath), "prompt.md");
 const prompt = promptOpt
  ? readFileSync(promptOpt, "utf8").trim()
  : existsSync(siblingPrompt) ? readFileSync(siblingPrompt, "utf8").trim() : "";
 let ir = JSON.parse(readFileSync(irPath, "utf8")) as IR;
 const range = (s: string) => { const [a, b] = s.split("-").map(Number); return (n: number) => n >= a! && n <= b!; };
 const train = range(opt("--train") ?? "1-10"), hold = range(opt("--holdout") ?? "11-20");
 const road = (opt("--road") ?? "haiku-skill,sonnet-skill").split(","), failArms = (opt("--fail") ?? "haiku-none").split(",");
 const pick = (inRange: (n: number) => boolean) => (r: { task: string; arm: string; rep: number }) => r.task.split("@")[0] === task && road.includes(r.arm) && inRange(r.rep);
 const fpick = (inRange: (n: number) => boolean) => (r: { task: string; arm: string; rep: number }) => r.task.split("@")[0] === task && failArms.includes(r.arm) && inRange(r.rep);
 cacheCommands(dirs);
 const log: Record<string, unknown>[] = [];
 const maxRounds = Number(opt("--rounds") ?? 6);
 if (!Number.isInteger(maxRounds) || maxRounds < 0) { console.error("--rounds must be a non-negative integer"); process.exit(64); }
 for (let round = 0; round <= maxRounds; round++) {
  const tr = evaluatePack(ir, name, prompt, dirs, pick(train), fpick(train));
  const ho = evaluatePack(ir, name, prompt, dirs, pick(hold), fpick(hold));
  const row = { round, train: scoreSet(tr), holdout: scoreSet(ho) };
  console.log(`round ${round}: train ${JSON.stringify(row.train)}  holdout ${JSON.stringify(row.holdout)}`);
  const { ir: nextIr, ops } = round < maxRounds && (row.train.falseBlocked > 0 || row.train.reachedDone !== row.train.passing || row.train.caught !== row.train.failing)
   ? tuneOnce(ir, name, tr, { pruneNoOps: argv.includes("--prune") })
   : { ir, ops: [] };
  log.push({ ...row, ops });
  for (const o of ops) console.log(`   ${o}`);
  if (ops.length === 0) break;
  ir = nextIr;
 }
 const out = opt("--out") ?? join(dirname(skillPath), "tuned");
 const compiled = compileSkill(skill, basename(skillPath), { mode: "ir", ir, state });
 if (compiled.report.admitted) {
  mkdirSync(out, { recursive: true });
  writeCompiledMarkdown(out, compiled);
  writeFileSync(join(out, "ir.json"), JSON.stringify(compiled.ir, null, 2) + "\n");
  writeFileSync(join(out, "tune-report.json"), JSON.stringify({ task, state, rounds: log, report: compiled.report }, null, 2) + "\n");
 }
 console.log(`${compiled.report.admitted ? "admitted" : "REFUSED"} (state=${state}): ${compiled.report.files.join(", ")}${compiled.report.problems.length ? `\n  ${compiled.report.problems.join("\n  ")}` : ""}`);
 if (!compiled.report.admitted) process.exitCode = 1;
}
