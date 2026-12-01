import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Config, Proposal, Reflex } from "../types";
import { clusters, distilled } from "./distill";
import { review } from "./lifecycle";
import { readPool } from "./log";
import { hasRemedy, outcomesByHash } from "./outcome";

/** Pooled lifecycle and validated distill answers; the invoking adapter owns mutations/log writes. */
export function reviewHarness(home: string, reflexes: Reflex[], config: Config): { proposals: Proposal[]; problems: string[]; stats: string[] } {
 const pool = readPool(home);
 if (pool.errors.length) return {
  proposals: [],
  problems: pool.errors.map((error) => `harness pool incomplete: ${error}`),
  stats: [`harness outcomes (pooled): unavailable — incomplete evidence (${pool.errors.length} error(s))`],
 };
 const learnedDir = join(home, "learned", "_harness");
 const proposals = review({ scope: "harness", reflexes, rows: pool.rows, config, learnedDir });
 const outcomes = outcomesByHash(pool.rows);
 const stats = [`harness outcomes (pooled ${pool.projects} project log(s), endpoint passed per session):`,
 ...reflexes.filter((r) => r.scope === "harness").map((r) => {
  const o = outcomes.get(r.hash);
  const endpoint = r.on === "result" && r.do === "inject" && !hasRemedy(r.body) ? "signature recurrence" : "recovery";
  return `  ${r.id} (${r.state}, ${endpoint} endpoint): with hint ${o?.treated.recovered ?? 0}/${o?.treated.n ?? 0}, without ${o?.control.recovered ?? 0}/${o?.control.n ?? 0}, suggestion followed ${o?.followedOk ?? 0} ok / ${o?.followedFail ?? 0} failed`;
 }),
 ];
 const problems: string[] = [];
 const path = join(home, "distill", "_harness.json");
 try {
  if (existsSync(path)) {
   if (statSync(path).size > 256 * 1024) problems.push("harness distill answer exceeds 256 KiB");
   else {
    const existing = reflexes.filter((r) => r.scope !== "project");
    const answer = distilled(readFileSync(path, "utf8"), clusters(pool.rows, { existing }), {
     learnedDir, key: "_harness", existing, rows: pool.rows,
    });
    problems.push(...answer.problems.map((problem) => `harness: ${problem}`));
    const paths = new Set(proposals.map((p) => p.path));
    proposals.push(...answer.proposals.filter((p) => !paths.has(p.path)));
   }
  }
 } catch (e) {
  problems.push(`harness distill answer is unreadable: ${e instanceof Error ? e.message : String(e)}`);
 }
 return { proposals, problems, stats };
}
