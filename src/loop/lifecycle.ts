import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Application, ApplyOutcome, Config, LogRow, Proposal, Reflex } from "../types";
import { normalizeRoot, sha256 } from "../core/project";
import { harnessProblem, parseReflex } from "../core/parse";
import { fmField, setFrontmatterState, renewLifecycleEpoch } from "./frontmatter";
import { identityDigest, learn, rejectedIdentities } from "./learn";
import { outcomesByHash, recoveryRate, type Outcome } from "./outcome";
import { trustHashes } from "./trust";
import { readPool } from "./log";
import { scrubRule } from "./scrub";

const DAY = 86_400_000;

interface Stats {
 fires: number; // every match, shadow included
 sessions: Set<string>; // distinct writer sessions with a fire — promotion evidence
 legacy: number; // session-less legacy fires, one unit each
 presented: number; // asks the user actually saw (delivered=true) — demotion evidence
 overrides: number;
 firstSeen?: number; // earliest fired/override row mentioning the hash
 lastFire?: number;
}

/** Self-recovery bar: a shadow rule whose control sessions recover this often has nothing to teach (#82: the dashboard's "not needed" state). */
export const SELF_RECOVERY = 0.9;

/** Why outcome evidence removes an active learned inject, or undefined while it holds up (#82: the dashboard's "not helping" state reuses this verbatim). */
export function outcomeVerdict(o: Outcome, min: number): string | undefined {
 // a stop block that keeps drawing corrections or stop instructions right after it is delivered does harm, not just no good
 if (o.harmed && o.harmed.treated >= min && o.harmed.treated > o.treated.recovered) {
  return `outcome: ${o.harmed.treated} of ${o.treated.n} blocked stops drew a correction or stop instruction (harmful continuations) vs ${o.treated.recovered} recoveries`;
 }
 if (o.treated.n >= min && o.control.n >= min && recoveryRate(o.treated) <= recoveryRate(o.control)) {
  return `outcome: with hint ${o.treated.recovered}/${o.treated.n} sessions recovered, without ${o.control.recovered}/${o.control.n} — no measurable help`;
 }
 const followed = o.followedOk + o.followedFail;
 if (followed >= min && o.followedFail > o.followedOk) {
  return `outcome: suggestion followed ${followed}x and failed ${o.followedFail}x — the hint misleads`;
 }
 return undefined;
}

function statsByHash(rows: LogRow[], root?: string): Map<string, Stats> {
 const byHash = new Map<string, Stats>();
 const normalizedRoot = root === undefined ? undefined : normalizeRoot(root);
 for (const row of rows) {
  if (row.kind !== "fired" && row.kind !== "override") continue;
  if (normalizedRoot !== undefined && (typeof row.root !== "string" || normalizeRoot(row.root) !== normalizedRoot)) continue;
  let s = byHash.get(row.hash);
  if (!s) {
   s = { fires: 0, sessions: new Set(), legacy: 0, presented: 0, overrides: 0 };
   byHash.set(row.hash, s);
  }
  if (row.kind === "fired") {
   s.fires++;
   if (row.session === undefined) s.legacy++;
   else s.sessions.add(row.session);
   s.lastFire = Math.max(s.lastFire ?? row.ts, row.ts);
   if (row.action === "ask" && row.delivered) s.presented++;
  } else {
   s.overrides++;
  }
  s.firstSeen = Math.min(s.firstSeen ?? row.ts, row.ts);
 }
 return byHash;
}


function mtimeOf(path: string): number | undefined {
 try {
  return statSync(path).mtimeMs;
 } catch {
  return undefined;
 }
}

/**
  * Proposes lifecycle transitions for project-scope reflexes plus, when `learnedDir` and
  * worktree `root` are given, learned-file creates. Without them review is lifecycle-only:
  * no mining, no creates.
  */
export function review(opts: {
 reflexes: Reflex[];
 rows: LogRow[];
 config: Config;
 now?: number;
 key?: string;
 /** lane digest stamped into learned-file footers: the worktree root that mined them (issue #8) */
 lane?: string;
 /** Harness pass is lifecycle-only over complete pooled rows, with separate capacity. */
 scope?: "project" | "harness";
 poolErrors?: string[];
} & (
  | { learnedDir: string; root: string }
  | { learnedDir?: undefined; root?: string }
  | { scope: "harness"; learnedDir: string; root?: undefined }
 )): Proposal[] {
 const harness = opts.scope === "harness";
 if (harness && opts.poolErrors?.length) return [];
 const now = opts.now ?? Date.now();
 const window = opts.config.pruneAfterDays * DAY;
 const proposals: Proposal[] = [];
 // Project lane-less legacy lessons remain inert; harness lessons are intentionally lane-less.
 const judged = opts.reflexes.filter((r) => harness ? r.scope === "harness" :
  r.scope === "project" && !(r.learned && r.learnedLane === undefined));
 // Learned files are identified by their configured directory; home-scoped ones are one
 // shared object, not separate worktree copies.
 const learnedNorm = opts.learnedDir ? normalizeRoot(resolve(opts.learnedDir)) : undefined;
 const isLearned = (r: Reflex) => learnedNorm !== undefined && normalizeRoot(dirname(resolve(r.path))) === learnedNorm;
 let shared: Set<Reflex> | undefined;
 if (!opts.config.learnedInRepo) {
  for (const r of judged) if (isLearned(r)) (shared ??= new Set()).add(r);
 }
 const allStats = judged.length > 0 && (opts.root === undefined || shared) ? statsByHash(opts.rows) : undefined;
 const localStats = opts.root === undefined ? allStats
  : judged.length > (shared?.size ?? 0) ? statsByHash(opts.rows, opts.root) : undefined;
 const statsFor = (r: Reflex) => (shared?.has(r) ? allStats : localStats)?.get(r.hash);
 // outcome evidence follows the same ownership split as fire statistics
 const allOutcomes = allStats && outcomesByHash(opts.rows);
 const localOutcomes = opts.root === undefined ? allOutcomes : localStats && outcomesByHash(opts.rows, opts.root);
 const outcomeFor = (r: Reflex) => (shared?.has(r) ? allOutcomes : localOutcomes)?.get(r.hash);
 // verdicts follow the same ownership split: worktree-local learned files (learnedInRepo)
 // ignore a sibling worktree's tombstones; the shared home directory keeps project-wide ones
 const rejected = rejectedIdentities(opts.rows, opts.config.learnedInRepo ? opts.root : undefined);
 const min = opts.config.outcomeMinSamples;
 for (const r of judged) {
  const s = statsFor(r);
  const fires = s?.fires ?? 0;
  const overrides = s?.overrides ?? 0;
  if (r.state === "shadow") {
   // distinct sessions count toward promotion (one stubborn session is one vote);
   // a single override or an earlier outcome verdict disqualifies
   const units = (s?.sessions.size ?? 0) + (s?.legacy ?? 0);
   if (units < opts.config.promoteAfter || overrides > 0 || rejected.has(identityDigest(r))) continue;
   // shadow fires are the no-hint baseline: sessions that already recover have nothing to learn
   const o = outcomeFor(r);
   if (o && o.control.n >= min && recoveryRate(o.control) >= SELF_RECOVERY) continue;
   proposals.push({
    kind: "promote",
    path: r.path,
    reflex: r,
    reason: `shadow fired ${fires}x across ${units} session(s) with ${overrides} overrides (promoteAfter=${opts.config.promoteAfter})`,
   });
   continue;
  }
  // active learned inject: outcome evidence (holdout comparison, adoption) can remove it for good.
  // This runs before idleness pruning so an outcome-qualified delete always leaves its tombstone.
  if ((r.do === "inject" || (r.do === "block" && r.on === "stop")) && isLearned(r)) {
   const o = outcomeFor(r);
   const verdict = rejected.has(identityDigest(r)) ? "outcome: this rule's identity was already rejected" : o && outcomeVerdict(o, min);
   if (verdict) {
    proposals.push({ kind: "delete", path: r.path, reflex: r, reason: verdict, verdict: true });
    continue;
   }
  }
  // prune: a dead reflex is deleted before it is demoted
  const recentFire = s?.lastFire !== undefined && s.lastFire >= now - window;
  if (!recentFire) {
   const age = s?.firstSeen ?? mtimeOf(r.path);
   if (age !== undefined && now - age > window) {
    proposals.push({
     kind: "delete",
     path: r.path,
     reflex: r,
     reason: `no fires in ${opts.config.pruneAfterDays}d (fires=${fires}, age ${Math.floor((now - age) / DAY)}d)`,
    });
    continue;
   }
  }
  const presented = s?.presented ?? 0;
  if (r.do === "ask" && presented >= 4 && overrides / presented > opts.config.demoteOverrideRatio) {
   proposals.push({
    kind: "demote",
    path: r.path,
    reflex: r,
    reason: `ask presented ${presented}x, ${overrides} overrides (ratio ${(overrides / presented).toFixed(2)} > ${opts.config.demoteOverrideRatio})`,
   });
  }
 }
 // maxActive over the PROJECTED set: removals/demotes planned above free real slots;
 // promotions are admitted only into capacity that survives projection (D4: defer,
 // never churn an incumbent out for a newcomer). Capacity counts inert lane-less
 // learned actives too — they get no proposals but still occupy a delivery slot at
 // apply time — and a fractional cap only ever holds floor() whole slots.
 const cap = Math.floor(opts.config.maxActive);
 const activeCount = opts.reflexes.filter((r) => (harness ? r.scope === "harness" : r.scope === "project") && r.state === "active").length;
 const plannedRemovals = proposals.filter((p) => p.kind === "demote" || p.kind === "delete").length;
 let projected = activeCount - plannedRemovals + proposals.filter((p) => p.kind === "promote").length;
 // Correct only pre-existing excess, and only while the reviewed transitions still exceed
 // capacity: deletes alone can settle it, or their slots can admit reviewed promotions.
 const over = Math.min(activeCount - cap, projected - cap);
 if (over > 0) {
  // already over cap before any promotion: keep the existing lowest-match demotion
  // policy (deterministic ties by id) — these stay proposals, pending autonomy/user
  const touched = new Set(proposals.map((p) => p.path));
  judged
   .filter((r) => r.state === "active" && !touched.has(r.path))
   .sort(
    (a, b) =>
     (statsFor(a)?.fires ?? 0) - (statsFor(b)?.fires ?? 0) ||
     (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
   )
   .slice(0, over)
   .forEach((r) => {
    proposals.push({
     kind: "demote",
     path: r.path,
     reflex: r,
     reason: `over maxActive=${opts.config.maxActive}; lowest fires (${statsFor(r)?.fires ?? 0})`,
    });
    projected--;
   });
 }
 for (let i = proposals.length - 1; i >= 0 && projected > cap; i--) {
  if (proposals[i]!.kind !== "promote") continue;
  proposals.splice(i, 1); // deferred, not churned: re-proposes when capacity frees
  projected--;
 }
 if (!harness && opts.learnedDir && opts.root !== undefined)
  proposals.push(
   ...learn(opts.rows, { root: opts.root, learnedDir: opts.learnedDir, key: opts.key ?? "", existing: opts.reflexes, lane: opts.lane, rejected, sessionBoundPatterns: opts.config.sessionBoundPatterns }),
  );
 return proposals;
}

/**
  * Canonical mutation destination, or a rejection reason. Allowed parents: exactly the
  * project `.reflex` directory and the caller-CONFIGURED learned directory (default the
  * in-repo `<root>/.reflex/learned`; out-of-repo learned storage needs no project
  * `.reflex`). Static defenses only: real directories (no symlinks/junctions) resolved
  * through realpath. This is not an atomic compare-and-swap against a concurrent process.
  */
function canonicalDest(dest: string, root: string, create: boolean, learnedDir?: string, harnessDir?: string): { dest?: string; err?: string; harness?: boolean } {
 const rootReal = realpathSync(root);
 const reflex = join(rootReal, ".reflex");
 // the learned directory comes from the caller's configuration (learnedDirOf), never
 // inferred from the untrusted proposal path
 const learned = learnedDir ?? join(reflex, "learned");
 // The harness boundary is explicit caller configuration, never inferred from proposal text.
 const harness = harnessDir !== undefined && normalizeRoot(dirname(resolve(dest))) === normalizeRoot(resolve(harnessDir));
 const publicationDir = harness ? harnessDir! : learned;
 // an in-repo learned dir rides the project's .reflex boundary; only out-of-repo
 // learned storage works for a project with no .reflex at all
 const within = (path: string, dir: string): boolean => {
  const rel = relative(dir, resolve(path));
  return !rel.startsWith("..") && !isAbsolute(rel);
 };
 const learnedInProject = within(learned, reflex) || within(learned, join(resolve(root), ".reflex"));
 let reflexReal: string | undefined;
 if (!harness) try {
  const reflexStat = lstatSync(reflex);
  if (reflexStat.isSymbolicLink()) return { err: ".reflex is a linked directory" };
  if (!reflexStat.isDirectory()) return { err: ".reflex is not a directory" };
  reflexReal = realpathSync(reflex);
 } catch {
  if (learnedInProject && !harness) return { err: "project has no .reflex directory" };
 }
 // Check the harness container before recursive mkdir: a link there must not create
 // even an empty directory outside the selected home.
 for (const dir of harness ? [dirname(harnessDir!), harnessDir!] : [learned]) {
  let st;
  try { st = lstatSync(dir); } catch (e) {
   if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
   throw e;
  }
  if (st.isSymbolicLink()) return { err: "learned directory is a linked directory" };
  if (!st.isDirectory()) return { err: "learned directory is not a directory" };
 }
 if (create) mkdirSync(publicationDir, { recursive: true });
 let dirReal: string;
 try {
  dirReal = realpathSync(dirname(dest));
 } catch {
  return { err: `destination directory does not exist: ${dirname(dest)}` };
 }
 const learnedReal = !harness && existsSync(learned) ? realpathSync(learned) : undefined;
 const harnessReal = harness && harnessDir && existsSync(harnessDir) ? realpathSync(harnessDir) : undefined;
 const inBoundary = create ? dirReal === learnedReal || dirReal === harnessReal :
  dirReal === reflexReal || dirReal === learnedReal || dirReal === harnessReal;
 if (!inBoundary) {
  return { err: "destination is not a project rule directory (.reflex or the learned directory)" };
 }
 if (!create) {
  let st;
  try {
   st = lstatSync(dest);
  } catch (e) {
   if ((e as NodeJS.ErrnoException).code === "ENOENT") return { err: "target is missing" };
   throw e;
  }
  if (st.isSymbolicLink()) return { err: "target is a symlink" };
  if (!st.isFile()) return { err: "target is not a regular file" };
 }
 return { dest: join(dirReal, basename(dest)), harness: harnessReal !== undefined && dirReal === harnessReal };
}

/** Recheck pooled ownership at publication, not just when a proposal was computed. */
function harnessAdmission(r: Reflex, dir: string): string | undefined {
 const pool = readPool(dirname(dirname(resolve(dir))));
 if (pool.errors.length) return `harness pool incomplete: ${pool.errors.join("; ")}`;
 if (rejectedIdentities(pool.rows).has(identityDigest(r))) return "outcome: this rule's identity was already rejected";
 return undefined;
}

function apply(p: Proposal, root: string, learnedDir?: string, harnessDir?: string): ApplyOutcome {
 const create = p.kind === "create";
 const canon = canonicalDest(p.path, root, create, learnedDir, harnessDir);
 if (canon.err) return { status: "skipped", path: p.path, reason: canon.err };
 const target = canon.dest!;

 if (create) {
  // generated content must parse before it is ever written; learned files start shadow
  const content = scrubRule(p.content);
  const parsed = parseReflex(content, p.path, canon.harness ? "harness" : "project");
  if ("message" in parsed) return { status: "skipped", path: p.path, reason: `candidate does not parse: ${parsed.message}` };
  if (parsed.state !== "shadow") return { status: "skipped", path: p.path, reason: "created candidates must start shadow" };
  const problem = canon.harness && (harnessProblem(parsed) || harnessAdmission(parsed, harnessDir!));
  if (problem) return { status: "skipped", path: p.path, reason: problem };
  try {
   writeFileSync(target, content, { flag: "wx" });
  } catch (e) {
   if ((e as NodeJS.ErrnoException).code === "EEXIST") {
    return { status: "skipped", path: p.path, reason: "destination already has a file (conflict)" };
   }
   throw e;
  }
  return { status: "applied", path: target, hash: sha256(content) };
 }

 // updates and deletes act only on the exact bytes that were reviewed
 const r = p.reflex;
 if (!r) return { status: "skipped", path: p.path, reason: "proposal carries no reviewed reflex" };
 if (r.path !== p.path) return { status: "skipped", path: p.path, reason: "proposal path disagrees with the reviewed reflex path" };
 let current: string;
 try {
  current = readFileSync(target, "utf8");
 } catch {
  return { status: "skipped", path: p.path, reason: "target is missing (already gone or unreadable)" };
 }
 if (sha256(current) !== r.hash) {
  return { status: "skipped", path: p.path, reason: "file changed since review (stale proposal)" };
 }

 if (p.kind === "delete") {
  rmSync(target);
  return { status: "applied", path: target };
 }

 const state = p.kind === "promote" ? "active" : "shadow";
 const changed = setFrontmatterState(current, state);
 if (changed === current) return { status: "skipped", path: p.path, reason: `file is already ${state}` };
 // authored bytes stay authored: learned/generated files are scrubbed where they are written
 const next = renewLifecycleEpoch(changed);
 const reparsed = parseReflex(next, p.path, canon.harness ? "harness" : "project");
 if ("message" in reparsed) return { status: "skipped", path: p.path, reason: `transition would produce an invalid file: ${reparsed.message}` };
 if (reparsed.state !== state) return { status: "skipped", path: p.path, reason: "transition did not change the parsed state" };
 const problem = canon.harness && (harnessProblem(reparsed) ||
  (p.kind === "promote" && harnessAdmission(reparsed, harnessDir!)));
 if (problem) return { status: "skipped", path: p.path, reason: problem };
 // stage beside the target, then replace; the temp file is this operation's alone
 const tmp = `${target}.${process.pid}.tmp`;
 writeFileSync(tmp, next);
 try {
  renameSync(tmp, target);
 } catch (e) {
  rmSync(tmp, { force: true });
  throw e;
 }
 return { status: "applied", path: target, hash: sha256(next) };
}

/**
  * Applies one proposal against the given project root. Never throws: I/O failures are
  * `failed`, everything the runtime declines to touch (stale, missing, conflicting,
  * out-of-boundary, linked) is `skipped`, and only real on-disk effects are `applied`.
  */
export function applyProposal(p: Proposal, opts: { root: string; learnedDir?: string; harnessDir?: string }): ApplyOutcome {
 try {
  return apply(p, opts.root, opts.learnedDir, opts.harnessDir);
 } catch (e) {
  return { status: "failed", path: p.path, reason: e instanceof Error ? e.message : String(e) };
 }
}

const allowedBy = (p: Proposal, config: Config): boolean => {
 if (config.autonomy === "review") return false;
 // publication consent is separate from action autonomy: automatic creation of
 // learned files requires BOTH an autonomy level that permits it and learnedWrites "auto"
 if (p.kind === "create" && config.learnedWrites !== "auto") return false;
 if (config.autonomy === "auto") return true;
 const action = p.kind === "create" ? fmField(p.content, "do") : p.reflex.do;
 // removal is the safe direction: an outcome-verdict delete of a learned stop block needs no person (it still leaves its tombstone)
 if (p.kind === "delete" && p.verdict === true && p.reflex.on === "stop" && action === "block") return true;
 return action === "inject";
};

/**
  * Applies the subset permitted by autonomy and reports each outcome. With `home`, every
  * file the runtime itself wrote is trusted by its new hash — an explicit transition for
  * our own writes, not a blanket trust of changed project files. A write whose trust entry
  * could not be recorded is reported as applied-but-not-approved.
  */
export function autoApply(
 proposals: Proposal[],
 config: Config,
 root: string,
 home?: string,
 learnedDir?: string,
 capacity?: { maxActive: number; activeCount: number },
 harnessDir?: string,
): Application[] {
 const attempt = (p: Proposal): Application => {
  const outcome = applyProposal(p, { root, learnedDir, harnessDir });
  // approved = nothing needed trusting (delete), or the new hash landed in trust.json
  const homeTrusted = p.kind !== "create" ? p.reflex.scope === "harness" :
   harnessDir !== undefined && normalizeRoot(dirname(resolve(p.path))) === normalizeRoot(resolve(harnessDir));
  let approved = outcome.status === "applied" && (outcome.hash === undefined || homeTrusted);
  let trustError: string | undefined;
  if (outcome.status === "applied" && outcome.hash && home && !homeTrusted) {
   try {
    trustHashes(home, [outcome.hash]);
    approved = true;
   } catch (e) {
    approved = false; // written, but the trust write failed — surfaced, never silent
    trustError = e instanceof Error ? e.message : String(e);
   }
  }
  return trustError ? { proposal: p, outcome, approved, trustError } : { proposal: p, outcome, approved };
 };

 const allowed = proposals.filter((p) => allowedBy(p, config));
 const out: Application[] = [];
 // removals land first; only their real successes open promotion slots (D4). A demote
 // filtered out by autonomy or a failed delete never frees a fictional slot. A fractional
 // or negative cap holds only its whole floor of slots: no promotion enters a partial slot.
 let slots = capacity ? Math.floor(capacity.maxActive) - capacity.activeCount : Number.POSITIVE_INFINITY;
 for (const p of allowed.filter((p) => p.kind === "demote" || p.kind === "delete")) {
  const application = attempt(p);
  if (application.outcome.status === "applied") slots++;
  out.push(application);
 }
 for (const p of allowed.filter((p) => p.kind === "promote")) {
  if (slots <= 0) {
   out.push({
    proposal: p,
    outcome: { status: "skipped", path: p.path, reason: "maxActive reached: no removal freed a slot" },
    approved: false,
   });
   continue;
  }
  const application = attempt(p);
  if (application.outcome.status === "applied") slots--;
  out.push(application);
 }
 for (const p of allowed.filter((p) => p.kind === "create")) out.push(attempt(p)); // shadow files: no slot
 return out;
}

/** The tombstone an applied outcome-verdict delete leaves in the log, so its identity is never re-mined or re-promoted. */
export function verdictRow(p: Proposal, outcome: ApplyOutcome, at: { session?: string; root?: string }): LogRow | undefined {
 if (p.kind !== "delete" || !p.verdict || outcome.status !== "applied") return undefined;
 return { ts: Date.now(), kind: "verdict", reflex: p.reflex.id, hash: p.reflex.hash, identity: identityDigest(p.reflex), reason: p.reason, ...at };
}
