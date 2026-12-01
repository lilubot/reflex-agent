import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, opendirSync, readSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { Flow, PackManifest, ProfilesConfig, Project, Reflex, ReflexError, ReflexScope, UntrustedProfile, WhenClause } from "../types.ts";
import { checkFlow, checkFlowInventory, inspectFlow, isFlowFile } from "./flow.ts";
import { parsePackManifest, REFLEX_VERSION, validatePackDependencies } from "./pack-manifest.ts";
import { learnedDirOf } from "./project.ts";
import { harnessProblem, parseReflex } from "./parse.ts";
import { loadProfiles, packNameOf } from "./profile.ts";

const SCOPE_ORDER: Record<ReflexScope, number> = { project: 0, user: 1, pack: 2, harness: 3 };

// Pre-trust resource bounds (audit S3). Deliberate fixed policy, not config knobs:
// a malformed or hostile checkout must not stall the host before content is trusted.
const MAX_RULE_BYTES = 64 * 1024; // one rule file
const MAX_TOTAL_BYTES = 4 * 1024 * 1024; // all rule bytes read in one reload
const MAX_ENTRIES = 1_024; // directory entries visited in one reload
const REMOTE_CAP = 20_000; // remote~ input, same cap as matched signal fields

/** Normalize git remote URL per SPEC §3 (backslashes -> slashes, trailing `/` and `.git` stripped). */
function normalizeRemote(remote: string | undefined): string {
 return (remote ?? "")
  .trim()
  .replace(/\\/g, "/")
  .replace(/\/+$/, "")
  .replace(/\.git$/i, "");
}

/** Load-time `when:` (user/pack files only); every clause must hold. `failed` is per signal (evaluate). */
function whenHolds(reflex: { when: WhenClause[] }, project: Project): boolean {
 for (const clause of reflex.when) {
  if (clause.kind === "has") {
   if (!existsSync(join(project.root, clause.file))) return false;
  } else if (clause.kind === "remote" && !clause.regex.test(normalizeRemote(project.remote).slice(0, REMOTE_CAP))) {
   return false;
  }
 }
 return true;
}

/** One trust domain's resource ledger for one reload: every entry visited and every rule byte read. */
interface Budget {
 entries: number;
 bytes: number;
}

export interface LoadResult {
 reflexes: Reflex[];
 errors: ReflexError[];
 untrusted: Reflex[];
 /** flows (SPEC §13) that parsed and passed their check, same scope/trust/when rules as reflexes */
 flows: Flow[];
 untrustedFlows: Flow[];
 /** Raw deployed .md inventory, before parsing/when filtering; undefined if incomplete or refused. */
 packFiles: Map<string, string[]> | undefined;
 /** Domains whose load hit a cap and stopped early: `project` (repo `.reflex` + learned dir) and/or `home` (user + packs). */
 stopped: ("project" | "home")[];
 /** Optional merged role profiles from `<home>/profiles.json` and trusted `<repo>/.reflex/profiles.json`. */
 profiles?: ProfilesConfig;
 /** Untrusted `<repo>/.reflex/profiles.json` entries pending hash trust. */
 untrustedProfiles?: UntrustedProfile[];
 /** Optional parsed `pack.json` manifests keyed by pack directory name. */
 packManifests?: Map<string, PackManifest>;
}

/**
 * Bounded descriptor read shared by loader, pooled evidence and seed admission. Limits
 * apply to bytes actually read, including one sentinel; metadata cannot authorize growth.
 */
export function readBounded(path: string, maxBytes = MAX_RULE_BYTES): { content?: Buffer; err?: string; bytes: number } {
 let fd: number | undefined;
 let total = 0;
 try {
  fd = openSync(path, "r");
  const chunks: Buffer[] = [];
  while (total <= maxBytes) {
   // Small files never reserve the whole (potentially 64-MiB) policy limit.
   const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
   const n = readSync(fd, chunk, 0, chunk.length, null);
   if (n === 0) break;
   total += n;
   if (total > maxBytes) return { err: `file exceeds the ${maxBytes}-byte cap`, bytes: total };
   chunks.push(chunk.subarray(0, n));
  }
  return { content: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total), bytes: total };
 } catch (e) {
  return { err: `unreadable file: ${e instanceof Error ? e.message : String(e)}`, bytes: total };
 } finally {
  if (fd !== undefined) closeSync(fd);
 }
}

/**
 * Visits directory entries one at a time (no unbounded readdir array), counting every
 * entry against the reload budget. Returns true when loading must stop — the entry
 * budget was exhausted OR the visitor said "stop" (aggregate bytes) — so the caller
 * stops without silently keeping an order-dependent subset (F2).
 */
function eachEntry(dir: string, budget: Budget, visit: (name: string, isDir: boolean) => "stop" | void, out: LoadResult): boolean {
 let visited = 0;
 let dh;
 try {
  dh = opendirSync(dir);
 } catch (e) {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
   out.errors.push({ path: dir, message: "unreadable rule directory" });
   out.packFiles = undefined;
  }
  return false; // missing/unreadable dir contributes no rules
 }
 try {
  for (; ;) {
   const entry = dh.readSync();
   if (!entry) return false;
   visited++;
   if (++budget.entries > MAX_ENTRIES) {
    out.errors.push({ path: dir, message: `directory entry limit (${MAX_ENTRIES}) exceeded; later entries in this domain were not loaded` });
    out.packFiles = undefined;
    return true;
   }
   if (visit(entry.name, entry.isDirectory()) === "stop") return true;
  }
 } catch (e) {
  // Bun opens lazily: a missing dir can surface as ENOENT on first read, not at opendir — same "no rules" outcome.
  // A mid-scan ENOENT (entries already read) is a partial scan, not end-of-directory: record it and invalidate.
  if (visited > 0 || (e as NodeJS.ErrnoException).code !== "ENOENT") {
   out.errors.push({ path: dir, message: `directory scan failed: ${e instanceof Error ? e.message : String(e)}` });
   out.packFiles = undefined;
  }
  return false;
 } finally {
  dh.closeSync();
 }
}

/** true when `path` lies inside `dir` (component containment, any shared spelling). */
const isUnder = (path: string, dir: string): boolean => {
 const rel = relative(dir, path);
 return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/** One directory's outcome: `budget` stops the WHOLE reload; `refused` stops only this subtree (F1). */
type DirState = "ok" | "refused" | "budget";

function loadDir(
 dir: string,
 scope: ReflexScope,
 project: Project,
 isTrusted: (hash: string) => boolean,
 budget: Budget,
 out: LoadResult,
): DirState {
 if (scope === "project" || scope === "harness") {
  // The selected home may be linked; rule directories/container inside it may not.
  for (const boundary of scope === "harness" ? [dirname(dir), dir] : [dir]) {
   let st;
   try {
    st = lstatSync(boundary);
   } catch {
    return "ok";
   }
   if (st.isSymbolicLink()) {
    out.errors.push({ path: boundary, message: "linked rule directory" });
    return "refused";
   }
  }
 }
 return eachEntry(
  dir,
  budget,
  (name, isDir) => {
   if (isDir || !name.endsWith(".md")) return;
   const path = join(dir, name);
   let st;
   try {
    st = lstatSync(path);
   } catch {
    out.errors.push({ path, message: "unstatable entry" });
    if (scope === "pack") out.packFiles = undefined;
    return;
   }
   if (!st.isFile()) {
    out.errors.push({ path, message: "not a regular file" });
    if (scope === "pack") out.packFiles = undefined;
    return;
   }
   // readBounded adds one sentinel; never spend a full per-rule allowance past the domain's remainder.
   const read = readBounded(path, Math.min(MAX_RULE_BYTES, MAX_TOTAL_BYTES - budget.bytes));
   budget.bytes += read.bytes; // rejected reads consume the same domain budget as accepted reads
   if (budget.bytes > MAX_TOTAL_BYTES) {
    out.errors.push({ path, message: `aggregate rule bytes exceed ${MAX_TOTAL_BYTES}; later rules in this domain were not loaded` });
    out.packFiles = undefined;
    return "stop";
   }
   if (read.err) {
    out.errors.push({ path, message: read.err });
    if (scope === "pack") out.packFiles = undefined;
    return;
   }
   const content = read.content!.toString("utf8");
   // Inventory uses the same bounded, regular-file-only read, never applicability or parse success.
   if (scope === "pack") out.packFiles?.get(basename(dir))?.push(`${name} ${createHash("sha256").update(read.content!).digest("hex")}`);
   if (isFlowFile(content)) {
    if (scope === "harness") {
     out.errors.push({ path, message: "harness rules cannot be flows" });
     return;
    }
    const parsed = inspectFlow(content, path, scope, true);
    if ("message" in parsed) out.errors.push(parsed);
    else if (scope === "project" && !isTrusted(parsed.flow.hash)) out.untrustedFlows.push(parsed.flow);
    else if (scope === "project" || whenHolds(parsed.flow, project)) out.flows.push(parsed.flow);
    return;
   }
   const reflex = parseReflex(content, path, scope);
   if ("message" in reflex) {
    out.errors.push(reflex);
    return;
   }
   if (scope === "harness") {
    const problem = harnessProblem(reflex);
    if (problem) {
     out.errors.push({ path, message: problem });
     return;
    }
   }
   if (scope === "project" && !isTrusted(reflex.hash)) {
    out.untrusted.push(reflex);
    return;
   }
   if (scope !== "project" && !whenHolds(reflex, project)) return;
   out.reflexes.push(reflex);
  },
  out,
 ) ? "budget" : "ok";
}

export function loadReflexes(opts: {
 root: string;
 home: string;
 userHome?: string;
 project: Project;
 /** where learned files live; defaults to `<home>/learned/<project.key>` (SPEC §7) */
 learnedDir?: string;
 isTrusted: (hash: string) => boolean;
 /** Override runtime version used for `pack.json` `reflexMin` checks (defaults to REFLEX_VERSION). */
 reflexVersion?: string;
}): LoadResult {
 const out: LoadResult = { reflexes: [], errors: [], untrusted: [], flows: [], untrustedFlows: [], packFiles: new Map(), stopped: [] };
 // Two trust domains, two budgets (#17): content in the checkout can exhaust only its own
 // budget, never unload the owner's user/pack guards that load after it.
 const projectBudget: Budget = { entries: 0, bytes: 0 };
 const homeBudget: Budget = { entries: 0, bytes: 0 };

 // owner-selected home may legitimately live behind links (e.g. a symlinked dotfile
 // repo); only the rule DIRECTORIES inside it are policed, not the home's ancestors
 const projectDir = join(opts.root, ".reflex");
 const learnedDir = opts.learnedDir ?? learnedDirOf(opts.home, opts.project.key, opts.root, false);
 const projectState = loadDir(projectDir, "project", opts.project, opts.isTrusted, projectBudget, out);
 // F1: a refused linked `.reflex` refuses its DESCENDANTS too — lstat on an in-repo
 // learned dir follows the linked ancestor and would load external rules. An
 // out-of-repo learned dir is no descendant, and the user dir and packs are untouched.
 const skipLearned = projectState === "budget" || (projectState === "refused" && isUnder(learnedDir, projectDir));
 const learnedState = skipLearned ? projectState : loadDir(learnedDir, "project", opts.project, opts.isTrusted, projectBudget, out);
 if (learnedState === "budget") out.stopped.push("project");

 // Pack inventory describes only the home-domain scan below; project-domain trouble never voids it.
 out.packFiles = new Map();
 const manifests = new Map<string, { manifest: PackManifest; path: string }>();
 const presentPacks = new Set<string>();
 const badPacks = new Set<string>();
 let homeStopped =
  loadDir(opts.home, "user", opts.project, opts.isTrusted, homeBudget, out) === "budget" ||
  eachEntry(
   join(opts.home, "packs"),
   homeBudget,
   (name, isDir) => {
    if (!isDir) return;
    presentPacks.add(name);
    out.packFiles?.set(name, []);
    const packDir = join(opts.home, "packs", name);
    if (loadDir(packDir, "pack", opts.project, opts.isTrusted, homeBudget, out) === "budget") {
     badPacks.add(name);
     return "stop";
    }
    const manifestPath = join(packDir, "pack.json");
    let st;
    try {
     st = lstatSync(manifestPath);
    } catch (e) {
     if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      out.errors.push({ path: manifestPath, message: "pack.json: unstatable entry" });
      badPacks.add(name);
      out.packFiles = undefined;
     }
     return;
    }
    if (!st.isFile()) {
     out.errors.push({ path: manifestPath, message: "pack.json: not a regular file" });
     badPacks.add(name);
     out.packFiles = undefined;
     return;
    }
    const read = readBounded(manifestPath, Math.min(MAX_RULE_BYTES, MAX_TOTAL_BYTES - homeBudget.bytes));
    homeBudget.bytes += read.bytes;
    if (homeBudget.bytes > MAX_TOTAL_BYTES) {
     out.errors.push({ path: manifestPath, message: `aggregate rule bytes exceed ${MAX_TOTAL_BYTES}; later rules in this domain were not loaded` });
     badPacks.add(name);
     out.packFiles = undefined;
     return "stop";
    }
    if (read.err) {
     out.errors.push({ path: manifestPath, message: `pack.json: ${read.err}` });
     badPacks.add(name);
     out.packFiles = undefined;
     return;
    }
    const parsedManifest = parsePackManifest(read.content!.toString("utf8"), manifestPath, name);
    if ("message" in parsedManifest) {
     out.errors.push(parsedManifest);
     badPacks.add(name);
    } else {
     manifests.set(name, { manifest: parsedManifest, path: manifestPath });
    }
   },
   out,
  );
 if (!homeStopped) homeStopped = loadDir(join(opts.home, "learned", "_harness"), "harness", opts.project, opts.isTrusted, homeBudget, out) === "budget";
 if (homeStopped) {
  out.stopped.push("home");
  out.packFiles = undefined; // retain only a complete inventory
 }

 if (manifests.size > 0) {
  const depCheck = validatePackDependencies(manifests, presentPacks, opts.reflexVersion ?? REFLEX_VERSION, badPacks);
  out.errors.push(...depCheck.errors);
  for (const bad of depCheck.invalidPacks) badPacks.add(bad);
 }
 if (badPacks.size > 0) {
  out.reflexes = out.reflexes.filter((r) => {
   if (r.scope !== "pack") return true;
   const pack = packNameOf(r.path, opts.home);
   return pack === undefined || !badPacks.has(pack);
  });
  out.flows = out.flows.filter((f) => {
   if (f.scope !== "pack") return true;
   const pack = packNameOf(f.path, opts.home);
   return pack === undefined || !badPacks.has(pack);
  });
 }
 if (manifests.size > 0) {
  out.packManifests = new Map([...manifests].map(([k, v]) => [k, v.manifest]));
 }

 const profileLoad = loadProfiles({
  root: opts.root,
  home: opts.home,
  ...(opts.userHome !== undefined ? { userHome: opts.userHome } : {}),
  isTrusted: opts.isTrusted,
  projectRefused: projectState === "refused",
  projectBudget,
  homeBudget,
  projectStopped: out.stopped.includes("project"),
  homeStopped,
  readBounded,
 });
 out.errors.push(...profileLoad.errors);
 for (const dom of profileLoad.stopped) {
  if (!out.stopped.includes(dom)) out.stopped.push(dom);
  if (dom === "home") out.packFiles = undefined;
 }
 if (profileLoad.profiles !== undefined) out.profiles = profileLoad.profiles;
 if (profileLoad.untrustedProfiles !== undefined && profileLoad.untrustedProfiles.length > 0) {
  out.untrustedProfiles = profileLoad.untrustedProfiles;
 }

 // Leaf checks need no neighboring inventory; invalid files cannot win duplicate arbitration.
 out.flows = out.flows.filter(flow => {
  if (flow.steps.some(step => step.run) || flow.params?.length) return true;
  const report = checkFlow(flow);
  flow.warnings = report.warnings;
  if (!report.errors.length) return true;
  out.errors.push({ path: flow.path, message: `flow: check failed: ${report.errors.map(e => `${e.code} ${e.message}`).join("; ")}` });
  return false;
 });

 // Flow ids are unique per scope (SPEC §13.1): one runtime identity cannot back two files.
 // The lexically first path (forward slashes, plain byte compare) loads; every duplicate is a
 // visible error naming the id and the rejected path relative to its domain root.
 const survivorOf = new Map<string, Flow>();
 const flowPathKeys = new Map<string, Buffer>();
 for (const f of out.flows) {
  const pathKey = Buffer.from(f.path.replace(/\\/g, "/"), "utf8");
  flowPathKeys.set(f.path, pathKey);
  const key = `${f.scope}/${f.id}`;
  const prior = survivorOf.get(key);
  if (prior === undefined || Buffer.compare(flowPathKeys.get(prior.path)!, pathKey) > 0) survivorOf.set(key, f);
 }
 if (survivorOf.size < out.flows.length) {
  const dupFlowErrors: ReflexError[] = [];
  out.flows = out.flows.filter((f) => {
   if (survivorOf.get(`${f.scope}/${f.id}`) === f) return true;
   const rel = relative(f.scope === "project" ? opts.root : opts.home, f.path).replace(/\\/g, "/");
   dupFlowErrors.push({ path: f.path, message: `flow: duplicate id "${f.id}" (${rel})` });
   return false;
  });
  dupFlowErrors.sort((a, b) => Buffer.compare(flowPathKeys.get(a.path)!, flowPathKeys.get(b.path)!));
  out.errors.push(...dupFlowErrors);
 }

 // Resolve only this trusted, applicable inventory. An unavailable child fails its root;
 // neither a neighboring file nor an untrusted/wrong-scope stem can fill the identity.
 const roots = out.flows.filter(flow => flow.steps.some(step => step.run)).map(flow => `${flow.scope}/${flow.id}`);
 const reports = checkFlowInventory(out.flows, roots);
 out.flows = out.flows.filter(flow => {
  if (!flow.steps.some(step => step.run)) return true;
  const report = reports.get(`${flow.scope}/${flow.id}`)!;
  flow.warnings = report.warnings;
  if (!report.errors.length) return true;
  out.errors.push({ path: flow.path, message: `flow: check failed: ${report.errors.map(e => `${e.code} ${e.message}`).join("; ")}` });
  return false;
 });

 // A forecast may name only a flow that actually survived this reload's trust/load/check gates.
 out.reflexes = out.reflexes.filter((r) => {
  if (!r.forecast) return true;
  const flow = out.flows.find((f) => `${f.scope}/${f.id}` === r.forecast!.flow);
  if (flow?.steps.some((step) => step.name === r.forecast!.step && !step.terminal)) return true;
  out.errors.push({ path: r.path, message: "forecast requires a loaded flow and declared nonterminal step" });
  return false;
 });

 // Deterministic order: project < user < pack < harness, then id — plain compare, locale-independent.
 out.reflexes.sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
 out.flows.sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
 return out;
}
