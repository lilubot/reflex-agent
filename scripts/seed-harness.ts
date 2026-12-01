// Explicit, shadow-only import; never defaults to the live Reflex home.
// bun scripts/seed-harness.ts --home <home> --seed <markdown-dir> [--dir <OMP-sessions>]
// Optional corpus selectors: --limit 300 --until <iso> --since <days> --full --share 0.7
// Seed files were admitted upstream; pooled argument deltas are admitted here on
// the first half of held-out sessions and scored separately on the second half.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { harnessProblem, parseReflex } from "../src/core/parse.ts";
import { createRuleReader } from "./harness-rules.ts";
import { identityDigest, learn, rejectedIdentities } from "../src/loop/learn.ts";
import { applyProposal } from "../src/loop/lifecycle.ts";
import { readPool } from "../src/loop/log.ts";
import { loadOmpHistory } from "../src/loop/harvest.ts";
import { addTo, idfWeight, kindOf, replay, tally } from "../src/loop/replay.ts";
import type { Proposal, Reflex } from "../src/types.ts";

const argv = process.argv.slice(2);
const opt = (name: string): string | undefined => {
 const i = argv.indexOf(name);
 if (i < 0) return undefined;
 const value = argv[i + 1];
 if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
 return value;
};

function main(): void {
 const homeArg = opt("--home");
 const seedArg = opt("--seed");
 if (!homeArg || !seedArg) throw new Error("--home and --seed are required; no implicit Reflex home is used");
 const home = resolve(homeArg);
 const source = resolve(seedArg);
 const harnessDir = join(home, "learned", "_harness");
 const root = process.cwd();
 const share = Number(opt("--share") ?? 0.7);
 const limit = Number(opt("--limit") ?? 300);
 const untilArg = opt("--until");
 const until = untilArg === undefined ? undefined : Date.parse(untilArg);
 const sinceDays = opt("--since") === undefined ? undefined : Number(opt("--since"));
 if (!Number.isFinite(share) || share <= 0 || share >= 1) throw new Error("--share must be strictly between 0 and 1");
 if (!Number.isInteger(limit) || limit <= 0) throw new Error("--limit must be a positive integer");
 if (until !== undefined && Number.isNaN(until)) throw new Error("--until must be a valid timestamp");
 if (sinceDays !== undefined && (!Number.isFinite(sinceDays) || sinceDays < 0)) throw new Error("--since must be nonnegative days");

 // Do not read through a linked publication directory, even for deduplication.
 for (const dir of [join(home, "learned"), harnessDir]) {
  if (existsSync(dir) && (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory())) throw new Error(`refused linked or non-directory harness destination: ${dir}`);
 }
 const pool = readPool(home);
 if (pool.errors.length) throw new Error(`cannot check pooled tombstones: ${pool.errors.join("; ")}`);
 const rejected = rejectedIdentities(pool.rows);
 const existing: Reflex[] = [];
 const seen = new Set<string>();
 // Same 64-KiB per-file and 4-MiB/1024-entry bounds as the home loader, one shared budget (scripts/harness-rules.ts).
 const reader = createRuleReader({ noun: "rule", named: false });
 const readRule = (path: string): { r: Reflex; content: string } => {
  const { rule, content } = reader.read(path);
  return { r: rule, content };
 };
 if (existsSync(harnessDir)) {
  for (const { rule } of reader.scan(harnessDir)) {
   existing.push(rule);
   seen.add(identityDigest(rule));
  }
 }
 let imported = 0;
 let duplicates = 0;
 let refused = 0;
 const publish = (p: Extract<Proposal, { kind: "create" }>, r: Reflex): void => {
  if (r.state !== "shadow") throw new Error("new harness files must start shadow");
  const id = identityDigest(r);
  if (rejected.has(id)) throw new Error("identity was rejected by an earlier outcome verdict");
  if (seen.has(id)) {
   duplicates++;
   return;
  }
  const outcome = applyProposal(p, { root, harnessDir });
  if (outcome.status !== "applied") throw new Error(`publication refused: ${outcome.reason}`);
  seen.add(id);
  existing.push(r);
  imported++;
 };
 const files = readdirSync(source).filter((f) => f.endsWith(".md")).sort();
 for (const name of files) {
  try {
   const path = join(source, name);
   const { r, content } = readRule(path);
   // Publish exactly the bytes that were parsed, not a second read.
   publish({ kind: "create", path: join(harnessDir, name), content, reason: "imported admitted harness seed" }, r);
  } catch (e) {
   refused++;
   console.log(`seed: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
 }
 console.log(`seed: ${files.length} file(s): ${imported} imported, ${duplicates} already present, ${refused} rejected`);

 const history = loadOmpHistory({
  dir: opt("--dir") ?? join(homedir(), ".omp", "agent", "sessions"),
  limit, until, since: sinceDays === undefined ? undefined : Date.now() - sinceDays * 86_400_000,
  project: opt("--project"), pool: "all", full: argv.includes("--full"),
 });
 const measured = tally();
 let offered = 0;
 let admitted = 0;
 for (const g of history.groups) {
  if (g.sessions.length < 4) continue;
  const cut = Math.floor(g.sessions.length * share);
  const train = g.sessions.slice(0, cut).flatMap((s) => s.rows);
  const held = g.sessions.slice(cut);
  const half = Math.floor(held.length / 2);
  const candidates = new Map<Reflex, Extract<Proposal, { kind: "create" }>>();
  for (const p of learn(train, { root: "harvest", learnedDir: harnessDir, key: "_harness", existing, rejected })) {
   if (p.kind !== "create") continue;
   const r = parseReflex(p.content, p.path, "harness");
   if ("message" in r || harnessProblem(r) || kindOf(r.body) !== "delta") continue;
   candidates.set({ ...r, state: "active" }, p);
  }
  const weight = idfWeight(g.sessions);
  const validation = new Map([...candidates.keys()].map((r) => [r, tally()]));
  replay(held.slice(0, half), [...candidates.keys()], new Set(), weight, {
   fire: (r, v, saved) => addTo(validation.get(r)!, v, saved, r.body.length), error: () => { },
  });
  offered += candidates.size;
  for (const [r, t] of validation) {
   const keep = t.helpful > 0 && t.wrong === 0;
   console.log(`delta admit ${keep ? "+" : "-"} ${t.fires}f ${t.helpful}h ${t.wrong}w | ${(r.match.kind === "regex" ? r.match.source : r.match.kind === "and" ? r.match.matchers.map((m) => m.source).join(",") : "").slice(0, 70)}`);
   if (!keep) candidates.delete(r);
  }
  admitted += candidates.size;
  replay(held.slice(half), [...candidates.keys()], new Set(), weight, {
   fire: (r, v, saved) => addTo(measured, v, saved, r.body.length), error: () => { },
  });
  for (const [r, p] of candidates) {
   try {
    publish({ ...p, path: join(harnessDir, basename(p.path)) }, { ...r, state: "shadow" });
   } catch (e) {
    refused++;
    console.log(`delta: ${basename(p.path)}: ${e instanceof Error ? e.message : String(e)}`);
   }
  }
 }
 console.log(`delta: admitted=${admitted}/${offered} validation=helpful>0,wrong=0`);
 console.log(`delta test-half: fires=${measured.fires} helpful=${measured.helpful} wrong=${measured.wrong} neutral=${measured.neutral}`);
 console.log(`harness: ${harnessDir}`);
 if (refused) process.exitCode = 1;
}

try {
 main();
} catch (e) {
 console.log(`seed: ${e instanceof Error ? e.message : String(e)}`);
 process.exitCode = 1;
}
