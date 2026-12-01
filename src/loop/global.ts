import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseReflex } from "../core/parse";
import { sha256 } from "../core/project";
import { DEFAULT_FIELD, type ApplyOutcome, type Config, type Proposal, type Reflex } from "../types";
import { identityDigest, learnedPath, rejectedIdentities } from "./learn";
import { loadTombstones, readProjectLogs } from "./log";
import { outcomesByHash, recoveryRate, type Outcome } from "./outcome";
import { scrubRule } from "./scrub";

// Cross-project promotion (SPEC §10.4): a learned rule that beat its holdout control in at
// least two projects is proposed as an active `<home>/packs/learned/` rule, so one project's
// lesson becomes every project's starting point. Never automatic: packs act everywhere, so
// publication always needs the user's explicit selection in `/reflex global`.

const MIN_PROJECTS = 2;
const MAX_DIRS = 256;
const MAX_FILES = 256;
const MAX_FILE_BYTES = 64 * 1024;

/** Where accepted cross-project rules live: an ordinary pack named `learned`. */
export const globalDir = (home: string): string => join(home, "packs", "learned");

export const wins = (o: Outcome | undefined, min: number): o is Outcome =>
 o !== undefined && o.treated.n >= min && o.control.n >= min && recoveryRate(o.treated) > recoveryRate(o.control);

/**
 * Proposals for rules that won their outcome comparison in ≥2 projects' default (home-scoped)
 * learned directories and are not already a user/pack rule. Learned files kept in-repo
 * (`learnedInRepo`) are invisible here: their bytes live in worktrees this scan never opens.
 */
 export function globalProposals(opts: { home: string; config: Config; existing: Reflex[]; now?: number }): Proposal[] {
 const root = join(opts.home, "learned");
 if (!existsSync(root)) return [];
 if (loadTombstones(opts.home).error) return [];
 const have = new Set(opts.existing.filter((r) => r.scope !== "project").map(identityDigest));
 const byIdentity = new Map<string, { reflex: Reflex; projects: Map<string, Outcome> }>();
 for (const key of readdirSync(root).filter((name) => /^[0-9a-f]{12}$/.test(name)).slice(0, MAX_DIRS)) {
  const dir = join(root, key);
  if (!/^[0-9a-f]{12}$/.test(key) || !lstatSync(dir).isDirectory()) continue;
  const log = readProjectLogs(opts.home, key);
  if (log.tombstoneError) return [];
  if (!log.hasFiles || log.err) continue; // a corrupt or oversized line fails this project's evidence closed
  const rows = log.rows;
  const outcomes = outcomesByHash(rows);
  const rejected = rejectedIdentities(rows);
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".md")).slice(0, MAX_FILES)) {
   const path = join(dir, name);
   const st = lstatSync(path);
   if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
   const r = parseReflex(readFileSync(path, "utf8"), path, "project");
   if ("message" in r || r.do !== "inject") continue;
   const id = identityDigest(r);
   const o = outcomes.get(r.hash);
   if (have.has(id) || rejected.has(id) || !wins(o, opts.config.outcomeMinSamples)) continue;
   const entry = byIdentity.get(id) ?? { reflex: r, projects: new Map<string, Outcome>() };
   entry.projects.set(key, o);
   byIdentity.set(id, entry);
  }
 }
 const proposals: Proposal[] = [];
 for (const { reflex: r, projects } of byIdentity.values()) {
  if (projects.size < MIN_PROJECTS || r.match.kind !== "regex" || r.forecast) continue;
  const field = r.match.field ?? DEFAULT_FIELD[r.on];
  const evidence = [...projects].map(([k, o]) => `${k} ${o.treated.recovered}/${o.treated.n} vs ${o.control.recovered}/${o.control.n}`);
  const content = scrubRule(
   `---\non: ${r.on}\nmatch: ${field}~${r.match.source}\ndo: inject\nonce: session\n---\n${r.body}\n\n` +
   `<!-- reflex: learned ${new Date(opts.now ?? Date.now()).toISOString()} · project=global · tool=global · sig=${evidence.join("; ").replace(/-->/g, "")} -->\n`,
  );
  proposals.push({
   kind: "create",
   path: learnedPath(globalDir(opts.home), { on: r.on, field, source: r.match.source, body: r.body }),
   reason: `global: beat its holdout in ${projects.size} projects (with hint vs without: ${evidence.join("; ")})`,
   content,
  });
 }
 return proposals;
}

/**
 * Writes one accepted global proposal. Exclusive create inside the real `<home>/packs/learned`
 * directory only; content must parse as an active pack inject. Never throws.
 */
export function applyGlobal(p: Proposal, home: string): ApplyOutcome {
 try {
  if (p.kind !== "create") return { status: "skipped", path: p.path, reason: "global proposals are creates" };
  const dir = globalDir(home);
  // a linked `packs` would make mkdir create `learned` outside <home>: refuse before creating anything
  const packs = dirname(dir);
  if (existsSync(packs) && lstatSync(packs).isSymbolicLink()) return { status: "skipped", path: p.path, reason: "<home>/packs is a link" };
  mkdirSync(dir, { recursive: true });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) return { status: "skipped", path: p.path, reason: "packs/learned is not a real directory" };
  const real = realpathSync(dir);
  if (real !== join(realpathSync(home), "packs", "learned")) return { status: "skipped", path: p.path, reason: "packs/learned resolves outside <home>" };
  if (!existsSync(dirname(p.path)) || realpathSync(dirname(p.path)) !== real) {
   return { status: "skipped", path: p.path, reason: "destination is not <home>/packs/learned" };
  }
  const content = scrubRule(p.content);
  const parsed = parseReflex(content, p.path, "pack");
  if ("message" in parsed) return { status: "skipped", path: p.path, reason: `candidate does not parse: ${parsed.message}` };
  if (parsed.do !== "inject" || parsed.state !== "active") return { status: "skipped", path: p.path, reason: "global rules are active injects" };
  try {
   writeFileSync(p.path, content, { flag: "wx" });
  } catch (e) {
   if ((e as NodeJS.ErrnoException).code === "EEXIST") return { status: "skipped", path: p.path, reason: "destination already has a file (conflict)" };
   throw e;
  }
  return { status: "applied", path: p.path, hash: sha256(content) };
 } catch (e) {
  return { status: "failed", path: p.path, reason: e instanceof Error ? e.message : String(e) };
 }
}
