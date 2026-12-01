import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadReflexes, parseReflex } from "../../src/core";
import * as logs from "../../src/loop/log";
import { applyProposal, autoApply, review } from "../../src/loop/lifecycle";
import { clusters, distilled } from "../../src/loop/distill";
import { identityDigest, renderLearned } from "../../src/loop/learn";
import { DEFAULT_CONFIG, type LogRow, type Proposal, type Reflex } from "../../src/types";

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "reflex-harness-")); temps.push(dir); return dir; };
const put = (path: string, content: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
const content = (body = "Use the supported API.") => renderLearned({ on: "result", field: "text", source: "Error: missing", body, ts: 1, tool: "bash", sig: "missing" }, "_harness");
const parsed = (path: string, text = content()): Reflex => {
 const rule = parseReflex(text, path, "harness");
 if ("message" in rule) throw new Error(rule.message);
 return rule;
};
const fire = (rule: Reflex, session: string): LogRow => ({ ts: Date.now(), kind: "fired", hash: rule.hash, reflex: rule.id, event: "result", action: "inject", shadow: true, delivered: false, snippet: rule.body, session });
const failure = (session: string, text: string, root: string): LogRow[] => [
 { ts: 1, kind: "tool", tool: "bash", command: "uv inspect.py", call: "same", session, root },
 { ts: 2, kind: "result", tool: "bash", text, error: true, call: "same", session, root },
];

// Each case requires the harness loader assertion before exercising newly exported APIs,
// so replaying this file on main demonstrates absent behavior rather than a missing import.
test("pooled promotion namespaces equal session IDs and leaves project capacity alone", () => {
 const home = temp(), root = temp(), dir = join(home, "learned", "_harness"), path = join(dir, "lesson.md");
 put(path, content());
 const loaded = loadReflexes({ home, root, project: { root, key: "alpha" }, isTrusted: () => false });
 expect(loaded.reflexes.map((r) => r.scope)).toEqual(["harness"]);
 const rule = loaded.reflexes[0]!;
 logs.openLog(home, "alpha").append(fire(rule, "same"));
 logs.openLog(home, "beta").append(fire(rule, "same"));
 const pool = logs.readPool(home);
 expect(pool.errors).toEqual([]);
 expect(pool.projects).toBe(2);
 expect(new Set(pool.rows.filter((r) => "session" in r).map((r) => "session" in r ? r.session : undefined)).size).toBe(2);
 const config = { ...DEFAULT_CONFIG, promoteAfter: 2, maxActive: 1, autonomy: "auto" as const, learnedWrites: "auto" as const };
 const project = { ...rule, scope: "project" as const, learnedLane: "lane", state: "active" as const, path: join(root, ".reflex", "guard.md") };
 const proposals = review({ scope: "harness", reflexes: [rule, project], rows: pool.rows, config, learnedDir: dir });
 expect(proposals.map((p) => p.kind)).toEqual(["promote"]);
 const applied = autoApply(proposals, config, root, home, undefined, { maxActive: 1, activeCount: 0 }, dir);
 expect(applied[0]?.outcome.status).toBe("applied");
 expect(readFileSync(path, "utf8")).toContain("state: active");
});

test("incomplete pooled evidence never promotes or prunes harness rules", () => {
 const home = temp(), root = temp(), dir = join(home, "learned", "_harness"), path = join(dir, "lesson.md");
 put(path, content());
 expect(loadReflexes({ home, root, project: { root, key: "alpha" }, isTrusted: () => false }).reflexes).toHaveLength(1);
 const rule = parsed(path);
 const log = logs.openLog(home, "alpha");
 log.append(fire(rule, "a")); log.append(fire(rule, "b"));
 put(join(home, "log", "beta.jsonl"), "{broken\n");
 let pool = logs.readPool(home);
 expect(pool.errors.length).toBeGreaterThan(0);
 expect(review({ scope: "harness", reflexes: [rule], rows: pool.rows, poolErrors: pool.errors, config: { ...DEFAULT_CONFIG, promoteAfter: 2 }, learnedDir: dir })).toEqual([]);
 truncateSync(join(home, "log", "beta.jsonl"), 64 * 1024 * 1024 + 1);
 pool = logs.readPool(home);
 expect(pool.errors.length).toBeGreaterThan(0);
});

test("legacy sessions remain separate from explicit names and from other projects", () => {
 const home = temp(), root = temp();
 put(join(home, "learned", "_harness", "lesson.md"), content());
 expect(loadReflexes({ home, root, project: { root, key: "alpha" }, isTrusted: () => false }).reflexes).toHaveLength(1);
 for (const project of ["alpha", "beta"]) {
  const log = logs.openLog(home, project);
  for (const row of failure("legacy:0", "Error: missing", root)) log.append(row);
  log.append({ ts: 3, kind: "session", project, active: 0, shadow: 0 });
  for (const row of failure("", "Error: missing", root)) { const { session: _session, ...legacy } = row as Extract<LogRow, { kind: "tool" | "result" }>; log.append(legacy); }
 }
 const pool = logs.readPool(home);
 const sessions = pool.rows.filter((r) => r.kind === "tool").map((r) => r.session);
 expect(new Set(sessions).size).toBe(4);
});

test("pooled distill prefers cross-project failures and validates shadow lane-less creates", () => {
 const home = temp(), root = temp(), dir = join(home, "learned", "_harness");
 put(join(dir, "existing.md"), content("Existing hint."));
 expect(loadReflexes({ home, root, project: { root, key: "alpha" }, isTrusted: () => false }).reflexes).toHaveLength(1);
 for (const project of ["alpha", "beta"]) for (const row of failure("same", "Error: cross project", `/${project}`)) logs.openLog(home, project).append(row);
 for (const session of ["one", "two", "three"]) for (const row of failure(session, "Error: local storm", "/alpha")) logs.openLog(home, "alpha").append(row);
 const pool = logs.readPool(home);
 const list = clusters(pool.rows, { existing: [] });
 expect(list[0]).toMatchObject({ sig: "error: cross project", sessions: 2, projects: 2 });
 const answer = JSON.stringify([{ cluster: list[0]!.id, on: "result", match: "Error: cross project", body: "Use the supported operation." }]);
 const checked = distilled(answer, list, { learnedDir: dir, key: "_harness", rows: pool.rows, existing: [] });
 expect(checked.problems).toEqual([]);
 expect(checked.proposals).toHaveLength(1);
 const proposal = checked.proposals[0]!;
 expect(applyProposal(proposal, { root, harnessDir: dir }).status).toBe("applied");
 const rule = parsed(proposal.path, readFileSync(proposal.path, "utf8"));
 expect(rule).toMatchObject({ learned: true, once: "session", state: "shadow" });
 expect(rule.learnedLane).toBeUndefined();
 expect(applyProposal(proposal, { root, harnessDir: dir }).status).toBe("skipped");
});

test("harness publication rejects invalid learned shapes and stale reviewed hashes", () => {
 const home = temp(), root = temp(), dir = join(home, "learned", "_harness"), path = join(dir, "lesson.md");
 put(path, content());
 expect(loadReflexes({ home, root, project: { root, key: "alpha" }, isTrusted: () => false }).reflexes).toHaveLength(1);
 const rule = parsed(path);
 const invalid = { kind: "create" as const, path: join(dir, "invalid.md"), reason: "seed", content: content().replace("once: session", "once: turn") };
 expect(applyProposal(invalid, { root, harnessDir: dir }).status).toBe("skipped");
 expect(existsSync(invalid.path)).toBe(false);
 expect(applyProposal({ ...invalid, content: content().replace(" -->", " · lane=not-a-lane -->") }, { root, harnessDir: dir }).status).toBe("skipped");
 put(path, content("An intervening edit."));
 expect(applyProposal({ kind: "promote", path, reflex: rule, reason: "reviewed" }, { root, harnessDir: dir }).status).toBe("skipped");
});

test("linked harness destination cannot publish outside the configured home", () => {
 const home = temp(), root = temp(), outside = temp(), dir = join(home, "learned", "_harness");
 const safeDir = join(temp(), "learned", "_harness");
 const valid = { kind: "create" as const, path: join(safeDir, "valid.md"), reason: "seed", content: content() };
 expect(applyProposal(valid, { root, harnessDir: safeDir }).status).toBe("applied");
 mkdirSync(dirname(dir), { recursive: true });
 symlinkSync(outside, dir, process.platform === "win32" ? "junction" : "dir");
 const proposal = { kind: "create" as const, path: join(dir, "lesson.md"), reason: "seed", content: content() };
 expect(applyProposal(proposal, { root, harnessDir: dir }).status).toBe("skipped");
 expect(existsSync(join(outside, "lesson.md"))).toBe(false);
 const parentHome = temp(), parentOutside = temp(), parentDir = join(parentHome, "learned", "_harness");
 symlinkSync(parentOutside, join(parentHome, "learned"), process.platform === "win32" ? "junction" : "dir");
 expect(applyProposal({ ...valid, path: join(parentDir, "lesson.md") }, { root, harnessDir: parentDir }).status).toBe("skipped");
 expect(existsSync(join(parentOutside, "_harness"))).toBe(false);
 put(join(parentOutside, "_harness", "linked.md"), content());
 const loaded = loadReflexes({ home: parentHome, root, project: { root, key: "alpha" }, isTrusted: () => false });
 expect(loaded.reflexes).toEqual([]);
 expect(loaded.errors.some((error) => error.message.includes("linked"))).toBe(true);
});

test.each(["create", "promote"] as const)("harness %s rechecks foreign verdicts and incomplete evidence at mutation time", (kind) => {
 for (const blockedBy of ["verdict", "incomplete"] as const) {
  const home = temp(), root = temp(), dir = join(home, "learned", "_harness"), path = join(dir, "candidate.md");
  const rule = parsed(path);
  const proposal: Proposal = kind === "create" ? { kind, path, content: content(), reason: "reviewed candidate" } :
   { kind, path, reflex: rule, reason: "reviewed promotion" };
  if (kind === "promote") put(path, content());
  // A complete, unrejected home accepts the same proposal.
  const safeDir = join(temp(), "learned", "_harness"), safePath = join(safeDir, "candidate.md");
  if (kind === "promote") put(safePath, content());
  const safe: Proposal = proposal.kind === "create" ? { ...proposal, path: safePath } :
   { ...proposal, path: safePath, reflex: { ...rule, path: safePath } };
  expect(applyProposal(safe, { root, harnessDir: safeDir }).status).toBe("applied");
  // Simulates evidence changing while the review UI awaits the owner's selection.
  if (blockedBy === "verdict") logs.openLog(home, "foreign").append({
   ts: 1, kind: "verdict", reflex: "old-name", hash: "old-hash", identity: identityDigest(rule),
   reason: "outcome: rejected", session: "foreign", root: "/foreign",
  });
  else put(join(home, "log", "foreign.jsonl"), "{torn\n");
  const outcome = applyProposal(proposal, { root, harnessDir: dir });
  expect(outcome.status).toBe("skipped");
  expect(outcome.status !== "applied" ? outcome.reason : "").toMatch(blockedBy === "verdict" ? /reject|verdict/i : /incomplete|pool/i);
  if (kind === "create") expect(existsSync(path)).toBe(false);
  else {
   expect(readFileSync(path, "utf8")).toBe(content());
   // Retirement remains possible even when the pool is incomplete or rejects the identity.
   expect(applyProposal({ kind: "delete", path, reflex: rule, reason: "retire", verdict: true }, { root, harnessDir: dir }).status).toBe("applied");
  }
 }
});

test.each(["linked", "file"] as const)("home harness create, promote and delete ignore unrelated project .reflex %s entries", (entry) => {
 const home = temp(), root = temp(), dir = join(home, "learned", "_harness"), path = join(dir, "candidate.md");
 if (entry === "linked") symlinkSync(temp(), join(root, ".reflex"), process.platform === "win32" ? "junction" : "dir");
 else put(join(root, ".reflex"), "not a directory");
 expect(applyProposal({ kind: "create", path, content: content(), reason: "seed" }, { root, harnessDir: dir }).status).toBe("applied");
 const shadow = parsed(path, readFileSync(path, "utf8"));
 expect(applyProposal({ kind: "promote", path, reflex: shadow, reason: "promote" }, { root, harnessDir: dir }).status).toBe("applied");
 const active = parsed(path, readFileSync(path, "utf8"));
 expect(applyProposal({ kind: "delete", path, reflex: active, reason: "retire", verdict: true }, { root, harnessDir: dir }).status).toBe("applied");
 expect(applyProposal({ kind: "create", path: join(root, ".reflex", "learned", "bad.md"), content: content(), reason: "project" }, { root }).status).toBe("skipped");
});

test("pool reads no more than the byte limit plus sentinel after a stale small stat", () => {
 const home = temp(), path = join(home, "log", "growing.jsonl");
 const root = temp();
 put(join(home, "learned", "_harness", "lesson.md"), content());
 expect(loadReflexes({ home, root, project: { root, key: "alpha" }, isTrusted: () => false }).reflexes).toHaveLength(1);
 put(path, "");
 const limit = 64 * 1024 * 1024;
 truncateSync(path, limit + 4096);
 const originalStat = fs.lstatSync, originalReadFile = fs.readFileSync, originalRead = fs.readSync;
 const stale = originalStat(path);
 Object.defineProperty(stale, "size", { value: 0 });
 let observedBytes = 0;
 const stat = spyOn(fs, "lstatSync").mockImplementation(((candidate: fs.PathLike) =>
  String(candidate) === path ? stale : originalStat(candidate)) as typeof fs.lstatSync);
 const wholeFile = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
  const result = originalReadFile(...args);
  if (String(args[0]) === path) observedBytes += typeof result === "string" ? Buffer.byteLength(result) : result.byteLength;
  return result;
 }) as typeof fs.readFileSync);
 const descriptor = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
  const n = originalRead(...args);
  observedBytes += n;
  return n;
 }) as typeof fs.readSync);
 try {
  const pool = logs.readPool(home);
  expect(pool.errors.length).toBeGreaterThan(0);
  expect(observedBytes).toBeGreaterThan(0);
  expect(observedBytes).toBeLessThanOrEqual(limit + 1);
 } finally {
  descriptor.mockRestore(); wholeFile.mockRestore(); stat.mockRestore();
 }
}, 30_000);
