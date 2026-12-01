import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReflex, projectKey, sha256 } from "../../src/core";
import * as loop from "../../src/loop";
import {
  applyProposal,
  deletedLines,
  distilled,
  globalProposals,
  identityDigest,
  openLog,
  outcomesByHash,
  poolVerdicts,
  readPool,
  readProjectLogs,
  review,
  sinceLines,
  verdictRow,
  type VerdictCursor,
} from "../../src/loop";
import { exportHome } from "../../src/loop/evidence";
import { reviewHarness } from "../../src/loop/harness";
import { renderLearned } from "../../src/loop/learn";
import { DEFAULT_CONFIG, type LogRow, type Reflex } from "../../src/types";

const MiB = 1024 * 1024;
const tmpDirs: string[] = [];

const makeTemp = (prefix = "reflex-rot-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let canLink = false;
try {
  const target = mkdtempSync(join(tmpdir(), "reflex-rot-link-"));
  const link = `${target}-sym`;
  symlinkSync(join(target, "a"), link);
  canLink = true;
  rmSync(link);
  rmSync(target, { recursive: true, force: true });
} catch {
  canLink = false;
}

const learnedLesson = (lane: string, match = "Error: missing dep", body = "Run `pnpm install` before retrying."): string =>
  renderLearned({ on: "result", field: "text", source: match, body, ts: 1, tool: "bash", sig: match.toLowerCase() }, lane);

const parseRule = (content: string, path: string, scope: "project" | "harness"): Reflex => {
  const parsed = parseReflex(content, path, scope);
  if ("message" in parsed) throw new Error(parsed.message);
  return parsed;
};

const fireAndOutcomeRows = (rule: Reflex, session: string, arm: "treated" | "control", recovered: boolean, tsBase: number, root?: string): LogRow[] => {
  const call = `${session}-c1`;
  const retryCall = `${session}-c2`;
  const base = root === undefined ? { session } : { session, root };
  const rows: LogRow[] = [
    { ts: tsBase, kind: "tool", tool: "bash", command: "uv run task.py", call, ...base },
    { ts: tsBase + 1, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call, ...base },
    {
      ts: tsBase + 2,
      kind: "fired",
      reflex: rule.id,
      hash: rule.hash,
      event: "result",
      action: "inject",
      shadow: rule.state === "shadow",
      delivered: arm === "treated",
      ...(arm === "control" ? { holdout: true } : {}),
      snippet: rule.body,
      call,
      ...base,
    },
  ];
  if (recovered) {
    rows.push(
      { ts: tsBase + 3, kind: "tool", tool: "bash", command: "uv run task.py", call: retryCall, ...base },
      { ts: tsBase + 4, kind: "result", tool: "bash", error: false, text: "ok", call: retryCall, ...base },
    );
  } else {
    for (let i = 0; i < 3; i++) {
      rows.push(
        { ts: tsBase + 3 + i * 2, kind: "tool", tool: "bash", command: "uv run task.py", call: `${retryCall}-${i}`, ...base },
        { ts: tsBase + 4 + i * 2, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call: `${retryCall}-${i}`, ...base },
      );
    }
  }
  return rows;
};

describe("T1.4 log rotation & tombstone preservation", () => {
  test("1. reproduces the >64 MiB cliff on unrotated logs vs steady-state rotated logs", () => {
    // Unrotated >64 MiB cliff still fails closed in readPool and exportHome
    const cliffHome = makeTemp("reflex-cliff-");
    mkdirSync(join(cliffHome, "log"), { recursive: true });
    const cliffPath = join(cliffHome, "log", "unrotated.jsonl");
    writeFileSync(cliffPath, "");
    truncateSync(cliffPath, 64 * MiB + 1024);
    expect(readPool(cliffHome).errors.some((e) => e.includes("exceeds 64 MiB"))).toBe(true);
    expect(() => exportHome(cliffHome, "2024-01-01", Date.parse("2024-01-03T00:00:00Z"))).toThrow();

    // Rotated logs keep every segment <= 16 MiB and bounded to MAX_LOG_FILES (<= 64 MiB total)
    const rotHome = makeTemp("reflex-rot-steady-");
    const log = openLog(rotHome, "proj01");
    // Pre-fill active log close to 16 MiB multiple times to surpass 64 MiB total written across rotations
    const chunkLine = `${JSON.stringify({ ts: 1704067200000, kind: "prompt", text: "p".repeat(280), session: "s1" })}\n`;
    const block = chunkLine.repeat(40_000); // ~13.8 MiB valid JSONL
    expect(Buffer.byteLength(block)).toBeLessThan(16 * MiB);

    let totalWritten = 0;
    for (let i = 0; i < 6; i++) {
      appendFileSync(log.path, block);
      totalWritten += Buffer.byteLength(block);
      // Force the next append to trigger rotation at 16 MiB (append ~2.5 MiB or trigger past threshold)
      const padCount = Math.ceil((16 * MiB - statSync(log.path).size + 100) / Buffer.byteLength(chunkLine));
      appendFileSync(log.path, chunkLine.repeat(Math.max(0, padCount - 1)));
      totalWritten += Math.max(0, padCount - 1) * Buffer.byteLength(chunkLine);
      log.append({ ts: 1704067200000 + i, kind: "prompt", text: `boundary-${i}`, session: "s1" });
    }
    expect(totalWritten).toBeGreaterThan(64 * MiB);

    const files = readdirSync(join(rotHome, "log")).filter((f) => f.endsWith(".jsonl"));
    expect(files.length).toBeLessThanOrEqual(4);
    for (const f of files) {
      expect(statSync(join(rotHome, "log", f)).size).toBeLessThanOrEqual(16 * MiB);
    }
    const pool = readPool(rotHome);
    expect(pool.errors).toEqual([]);
    expect(pool.projects).toBe(1);
    expect(() => exportHome(rotHome, "2024-01-01", Date.parse("2024-01-03T00:00:00Z"))).not.toThrow();
  }, 30_000);

  test("2. rotates at exact 16 MiB (16 * 1024 * 1024) default threshold with chronological naming", () => {
    expect((loop as Record<string, unknown>).MAX_LOG_BYTES).toBe(16 * MiB);
    expect((loop as Record<string, unknown>).MAX_LOG_FILES).toBe(4);
    expect((loop as Record<string, unknown>).MAX_TOMBSTONES_BYTES).toBe(16 * MiB);

    const h = makeTemp();
    const log = openLog(h, "exact16");
    const unit = `${JSON.stringify({ ts: 100, kind: "prompt", text: "a".repeat(200) })}\n`;
    const unitBytes = Buffer.byteLength(unit);
    const targetFill = 16 * MiB - 100;
    const count = Math.floor(targetFill / unitBytes);
    const remainder = targetFill - count * unitBytes;
    const lastFiller = `${JSON.stringify({ ts: 101, kind: "prompt", text: "b".repeat(remainder - 35) })}\n`;
    const exactPrefix = unit.repeat(count) + lastFiller;
    const prefixLen = Buffer.byteLength(exactPrefix);
    expect(prefixLen).toBeLessThan(16 * MiB);
    expect(prefixLen + 200).toBeGreaterThan(16 * MiB);

    writeFileSync(log.path, exactPrefix);
    // Append a ~200-byte row using default options (no opts passed)
    log.append({ ts: 200, kind: "prompt", text: "c".repeat(150) });

    const files = readdirSync(join(h, "log")).sort();
    expect(files).toHaveLength(2);
    const rotated = files.find((f) => f !== "exact16.jsonl")!;
    expect(rotated).toMatch(/^exact16\.\d{13,}-\d{4,}\.jsonl$/);
    expect(statSync(join(h, "log", rotated)).size).toBe(prefixLen);
    expect(statSync(log.path).size).toBeLessThan(300);
    if (process.platform !== "win32") {
      expect(statSync(log.path).mode & 0o777).toBe(0o600);
    }

    const parseLogFilename = (loop as Record<string, unknown>).parseLogFilename as
      | ((n: string) => { key: string; rotated: boolean; ts?: number; seq?: number } | undefined)
      | undefined;
    expect(parseLogFilename).toBeFunction();
    expect(parseLogFilename!(rotated)).toMatchObject({ key: "exact16", rotated: true });
    expect(parseLogFilename!("exact16.jsonl")).toEqual({ key: "exact16", rotated: false });
  });

  test("3. multi-rotation in 0 ms burst enforces bounded retention (maxFiles) and strict chronological order", () => {
    const h = makeTemp();
    const log = openLog(h, "burst", { maxBytes: 1024, maxFiles: 3 });
    for (let i = 0; i < 60; i++) {
      log.append({ ts: 1000 + i, kind: "prompt", text: `msg-${String(i).padStart(3, "0")}-${"x".repeat(160)}` });
    }
    const files = readdirSync(join(h, "log")).filter((f) => f.endsWith(".jsonl")).sort();
    expect(files).toHaveLength(3);
    expect(files[files.length - 1]).toBe("burst.jsonl");
    expect(files[0]! < files[1]!).toBe(true);
    expect(files[1]! < files[2]!).toBe(true);

    const rows = log.read();
    expect(rows.length).toBeGreaterThan(0);
    // Retained rows must be strictly increasing in ts and include the final appended message
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i]!.ts).toBeGreaterThan(rows[i - 1]!.ts);
    }
    const last = rows[rows.length - 1]!;
    expect(last.kind === "prompt" && last.text.startsWith("msg-059-")).toBe(true);
  });

  test("4. multi-segment readers (openLog.read, readPool, globalProposals, exportHome, reflex-report.mjs) unify sessions across rotation", async () => {
    const h = makeTemp("reflex-multi-");
    const rootA = makeTemp("reflex-root-a-");
    const rootB = makeTemp("reflex-root-b-");
    const keyA = projectKey(rootA);
    const keyB = projectKey(rootB);

    const ruleText = learnedLesson(keyA, "Error: missing dep", "Fixed by: `pnpm install` before running.");
    const ruleDirA = join(h, "learned", keyA);
    const ruleDirB = join(h, "learned", keyB);
    mkdirSync(ruleDirA, { recursive: true });
    mkdirSync(ruleDirB, { recursive: true });
    const activeRuleText = ruleText.replace("state: shadow", "state: active");
    writeFileSync(join(ruleDirA, "dep.md"), activeRuleText);
    writeFileSync(join(ruleDirB, "dep.md"), activeRuleText);
    const parsedA = parseRule(activeRuleText, join(ruleDirA, "dep.md"), "project");

    // Project A: write a single day-closed session spanning 3 segments (2 rotated + 1 active)
    const dayStart = Date.parse("2024-01-01T00:00:00.000Z");
    const logA = openLog(h, keyA, { maxBytes: 700, maxFiles: 6 });
    logA.append({ ts: dayStart + 100, kind: "session", project: keyA, host: "omp", session: "span-s1", root: rootA, active: 1, shadow: 0 });
    logA.append({ ts: dayStart + 200, kind: "tool", tool: "bash", command: "uv run task.py", call: "c1", session: "span-s1", root: rootA });
    logA.append({ ts: dayStart + 250, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call: "c1", session: "span-s1", root: rootA });
    logA.append({
      ts: dayStart + 300, kind: "fired", reflex: parsedA.id, hash: parsedA.hash, event: "result", action: "inject",
      shadow: false, delivered: true, snippet: parsedA.body, call: "c1", session: "span-s1", root: rootA,
    });
    // Force rotation before retry & end
    for (let i = 0; i < 3; i++) {
      logA.append({ ts: dayStart + 350 + i, kind: "prompt", text: `filler-${i}-${"z".repeat(220)}`, session: "other-filler", root: rootA });
    }
    logA.append({ ts: dayStart + 500, kind: "tool", tool: "bash", command: "uv run task.py", call: "c2", session: "span-s1", root: rootA });
    logA.append({ ts: dayStart + 600, kind: "result", tool: "bash", error: false, text: "ok", call: "c2", session: "span-s1", root: rootA });
    logA.append({ ts: dayStart + 700, kind: "end", session: "span-s1", root: rootA, tokens_in: 100, tokens_out: 20, cost_usd: 0.1, cost_basis: "actual", elapsed_ms: 600 });

    // Confirm multiple segments exist for Project A
    const segsA = readdirSync(join(h, "log")).filter((f) => f.startsWith(keyA) && f.endsWith(".jsonl"));
    expect(segsA.length).toBeGreaterThanOrEqual(2);

    // openLog.read() returns the session's rows chronologically
    const rowsA = logA.read();
    expect(rowsA.some((r) => r.kind === "session" && r.session === "span-s1")).toBe(true);
    expect(rowsA.some((r) => r.kind === "end" && r.session === "span-s1")).toBe(true);
    expect(rowsA.findIndex((r) => r.kind === "session") < rowsA.findIndex((r) => r.kind === "end")).toBe(true);

    // exportHome exports cleanly across rotated segments without "ambiguous project strata"
    const exported = exportHome(h, "2024-01-01", dayStart + 3 * 86_400_000);
    expect(exported).toHaveLength(1);
    expect(exported[0]!.rules[0]).toMatchObject({ hash: parsedA.hash, sessions: 1, fires: 1, delivered: 1, treated: { n: 1, recovered: 1 } });

    // Add control + treated episodes in Project A (more rotations) and Project B so globalProposals wins
    const logA2 = openLog(h, keyA, { maxBytes: 1200, maxFiles: 10 });
    for (const row of fireAndOutcomeRows(parsedA, "span-c1", "control", false, dayStart + 1000, rootA)) logA2.append(row);
    const logB = openLog(h, keyB, { maxBytes: 800, maxFiles: 10 });
    for (const row of fireAndOutcomeRows(parsedA, "b-t1", "treated", true, dayStart + 2000, rootB)) logB.append(row);
    for (const row of fireAndOutcomeRows(parsedA, "b-c1", "control", false, dayStart + 3000, rootB)) logB.append(row);

    const pool = readPool(h);
    expect(pool.errors).toEqual([]);
    expect(pool.projects).toBe(2);
    expect(outcomesByHash(pool.rows).get(parsedA.hash)).toMatchObject({ treated: { n: 2, recovered: 2 }, control: { n: 2, recovered: 0 } });

    const globals = globalProposals({ home: h, config: { ...DEFAULT_CONFIG, outcomeMinSamples: 1 }, existing: [] });
    expect(globals).toHaveLength(1);

    // scripts/reflex-report.mjs with multi-segment logs (--project, default, and --log-dir)
    const reportSandbox = makeTemp("reflex-report-bin-");
    mkdirSync(join(reportSandbox, "scripts"), { recursive: true });
    mkdirSync(join(reportSandbox, "dist"), { recursive: true });
    const sourceScript = resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/reflex-report.mjs");
    const sandboxScript = join(reportSandbox, "scripts", "reflex-report.mjs");
    copyFileSync(sourceScript, sandboxScript);
    const built = await Bun.build({
      entrypoints: [resolve(dirname(sourceScript), "../src/loop/report.ts")],
      outdir: join(reportSandbox, "dist"),
      naming: "reflex-report.js",
      target: "node",
    });
    expect(built.success).toBe(true);

    const repProj = spawnSync(process.execPath, [sandboxScript, "--home", h, "--project", keyA, "--json"], { encoding: "utf8" });
    expect(repProj.status).toBe(0);
    const repProjJson = JSON.parse(repProj.stdout) as { projects: number; reflexes: Array<{ id: string; outcome: { treated: { n: number; recovered: number } } | null }> };
    expect(repProjJson.projects).toBe(1);
    expect(repProjJson.reflexes.find((r) => r.id === parsedA.id)?.outcome?.treated).toMatchObject({ n: 1, recovered: 1 });

    const repAll = spawnSync(process.execPath, [sandboxScript, "--home", h, "--json"], { encoding: "utf8" });
    expect(repAll.status).toBe(0);
    expect((JSON.parse(repAll.stdout) as { projects: number }).projects).toBe(2);

    const repDir = spawnSync(process.execPath, [sandboxScript, "--log-dir", join(h, "log"), "--json"], { encoding: "utf8" });
    expect(repDir.status).toBe(0);
    expect((JSON.parse(repDir.stdout) as { projects: number }).projects).toBe(2);
  });

  test("5. tombstone survives multiple rotations and full segment eviction across all consumers", () => {
    const h = makeTemp("reflex-tomb-");
    const rootA = makeTemp("reflex-root-a-");
    const rootB = makeTemp("reflex-root-b-");
    const keyA = projectKey(rootA);
    const keyB = projectKey(rootB);

    const harnessDir = join(h, "learned", "_harness");
    mkdirSync(harnessDir, { recursive: true });
    const rulePath = join(harnessDir, "lesson.md");
    const activeRuleText = learnedLesson("_harness", "Error: missing dep", "Fixed by: `uv run fix.py`.").replace("state: shadow", "state: active");
    writeFileSync(rulePath, activeRuleText);
    const rule = parseRule(activeRuleText, rulePath, "harness");
    const id = identityDigest(rule);

    const logA = openLog(h, keyA);
    const logB = openLog(h, keyB);
    // Treated fails, control succeeds -> verdict delete
    for (const row of fireAndOutcomeRows(rule, "a-t", "treated", false, 1000, rootA)) logA.append(row);
    for (const row of fireAndOutcomeRows(rule, "a-c", "control", true, 2000, rootA)) logA.append(row);

    const poolBefore = readPool(h);
    const proposals = review({ scope: "harness", reflexes: [rule], rows: poolBefore.rows, config: { ...DEFAULT_CONFIG, outcomeMinSamples: 1 }, learnedDir: harnessDir });
    const del = proposals.find((p) => p.kind === "delete" && p.verdict);
    expect(del).toBeDefined();
    const applied = applyProposal(del!, { root: rootA, harnessDir });
    expect(applied.status).toBe("applied");
    const tomb = verdictRow(del!, applied, { session: "reviewer", root: rootA });
    expect(tomb).toBeDefined();
    const logARot = openLog(h, keyA, { maxBytes: 900, maxFiles: 2 });
    logARot.append(tomb!);

    // Rotate 6 more times with maxFiles: 2 so the segment containing `tomb` is evicted from <home>/log/
    for (let i = 0; i < 30; i++) {
      logARot.append({ ts: 5000 + i, kind: "prompt", text: `noise-${i}-${"n".repeat(250)}`, session: `noise-${i}` });
    }
    const remainingFiles = readdirSync(join(h, "log")).filter((f) => f.startsWith(keyA));
    expect(remainingFiles.length).toBeLessThanOrEqual(2);
    for (const f of remainingFiles) {
      expect(readFileSync(join(h, "log", f), "utf8")).not.toContain(`"identity":"${id}"`);
    }

    // tombstones.json persisted the verdict
    const tombPath = join(h, "tombstones.json");
    expect(existsSync(tombPath)).toBe(true);
    const tombIndex = JSON.parse(readFileSync(tombPath, "utf8")) as { version: number; tombstones: Array<{ identity: string; project: string }> };
    expect(tombIndex.version).toBe(1);
    expect(tombIndex.tombstones.some((t) => t.identity === id && t.project === keyA)).toBe(true);

    // Every consumer still sees/honors the evicted tombstone
    expect(logA.read().some((r) => r.kind === "verdict" && r.identity === id)).toBe(true);
    expect(readPool(h).rows.some((r) => r.kind === "verdict" && r.identity === id)).toBe(true);
    expect(poolVerdicts(h, new Map()).identities.has(id)).toBe(true);
    expect(deletedLines(logA.read()).join("\n")).toContain(id);

    // Re-minting the rule with a new byte hash cannot resurrect in review, harnessAdmission, distilled, or globalProposals
    const reMintedText = learnedLesson("_harness", "Error: missing dep", "Fixed by: `uv run fix.py`.")
      .replace("state: shadow", "state: active\nlifecycle: 11111111-1111-4111-8111-111111111111");
    writeFileSync(rulePath, reMintedText);
    const reMinted = parseRule(reMintedText, rulePath, "harness");
    expect(reMinted.hash).not.toBe(rule.hash);
    const harnessReview = reviewHarness(h, [reMinted], { ...DEFAULT_CONFIG, outcomeMinSamples: 1 });
    expect(harnessReview.proposals).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "delete", verdict: true })]));

    const shadowCandidate = learnedLesson("_harness", "Error: missing dep", "Fixed by: `uv run fix.py`.");
    expect(applyProposal({ kind: "create", path: join(harnessDir, "resurrect.md"), reason: "test", content: shadowCandidate }, { root: rootB, harnessDir }).status).toBe("skipped");

    // Project-level distilled & globalProposals also reject the evicted tombstone
    const projDirA = join(h, "learned", keyA);
    const projDirB = join(h, "learned", keyB);
    mkdirSync(projDirA, { recursive: true });
    mkdirSync(projDirB, { recursive: true });
    const projRule = learnedLesson(keyA, "Error: missing dep", "Fixed by: `uv run fix.py`.").replace("state: shadow", "state: active");
    writeFileSync(join(projDirA, "dep.md"), projRule);
    writeFileSync(join(projDirB, "dep.md"), projRule);
    const projParsed = parseRule(projRule, join(projDirA, "dep.md"), "project");
    for (const row of fireAndOutcomeRows(projParsed, "a-win", "treated", true, 9000, rootA)) logA.append(row);
    for (const row of fireAndOutcomeRows(projParsed, "a-lose", "control", false, 9500, rootA)) logA.append(row);
    for (const row of fireAndOutcomeRows(projParsed, "b-win", "treated", true, 9000, rootB)) logB.append(row);
    for (const row of fireAndOutcomeRows(projParsed, "b-lose", "control", false, 9500, rootB)) logB.append(row);
    expect(globalProposals({ home: h, config: { ...DEFAULT_CONFIG, outcomeMinSamples: 1 }, existing: [] })).toEqual([]);

    const dist = distilled(
      JSON.stringify([{ cluster: "c1", on: "result", match: "Error: missing dep", body: "Fixed by: `uv run fix.py`." }]),
      [{ id: "c1", sig: "error: missing dep", tool: "bash", count: 2, sessions: 2, projects: 1, examples: ["Error: missing dep"], failed: ["uv run task.py"], after: [], rootless: false }],
      { learnedDir: projDirA, key: keyA, existing: [], rows: logA.read() },
    );
    expect(dist.proposals).toEqual([]);
  });

  test("6. tombstone isolation: project-vs-project and learnedInRepo worktree-vs-worktree", () => {
    const h = makeTemp("reflex-iso-");
    const projA = "aaaaaaaaaaaa";
    const projB = "bbbbbbbbbbbb";
    const wtA = join(h, "wt-a");
    const wtB = join(h, "wt-b");

    const text = learnedLesson(projA, "Error: iso", "Fixed by: `uv run iso.py`.").replace(" -->", " · lane=1a2b3c -->");
    const ruleA = parseRule(text.replace("state: shadow", "state: active"), join(wtA, ".reflex", "learned", "iso.md"), "project");
    const ruleB = parseRule(text.replace("state: shadow", "state: active"), join(wtB, ".reflex", "learned", "iso.md"), "project");
    const id = identityDigest(ruleA);

    const logA = openLog(h, projA, { maxBytes: 500, maxFiles: 2 });
    logA.append({ ts: 100, kind: "verdict", reflex: ruleA.id, hash: ruleA.hash, identity: id, reason: "rejected", root: wtA, session: "s1" });
    for (let i = 0; i < 12; i++) {
      logA.append({ ts: 200 + i, kind: "prompt", text: `rot-${i}-${"x".repeat(220)}`, root: wtA, session: `s-${i}` });
    }

    // Evicted from projA logs, present in tombstones.json
    expect(existsSync(join(h, "tombstones.json"))).toBe(true);

    // Project B does NOT inherit Project A's project-scoped verdict
    const logB = openLog(h, projB, { maxBytes: 500, maxFiles: 2 });
    expect(logB.read().some((r) => r.kind === "verdict" && r.identity === id)).toBe(false);
    expect(review({ scope: "project", reflexes: [ruleB], rows: logB.read(), config: DEFAULT_CONFIG, root: wtB })).toEqual([]);

    // Same project key (shared remote), learnedInRepo: true -> wtA verdict blocks wtA, NOT wtB
    const rowsA = logA.read();
    const revWtA = review({ scope: "project", reflexes: [ruleA], rows: rowsA, config: { ...DEFAULT_CONFIG, learnedInRepo: true }, root: wtA, learnedDir: join(wtA, ".reflex", "learned") });
    const revWtB = review({ scope: "project", reflexes: [ruleB], rows: rowsA, config: { ...DEFAULT_CONFIG, learnedInRepo: true }, root: wtB, learnedDir: join(wtB, ".reflex", "learned") });
    expect(revWtA).toHaveLength(1);
    expect(revWtA[0]).toMatchObject({ kind: "delete", verdict: true });
    expect(revWtB).toEqual([]);

    // Harness scope ignores root/project and blocks everywhere via pooled tombstones
    expect(poolVerdicts(h, new Map()).identities.has(id)).toBe(true);
    expect(readPool(h).rows.some((r) => r.kind === "verdict" && r.identity === id)).toBe(true);
  });

  test("7. migrates/backfills oversized pre-rotation logs (including >64 MiB legacy cliff) without losing verdicts", () => {
    // Part A: small maxBytes split
    const h1 = makeTemp("reflex-mig-small-");
    mkdirSync(join(h1, "log"), { recursive: true });
    const path1 = join(h1, "log", "legacy1.jsonl");
    const verdict = `${JSON.stringify({ ts: 1, kind: "verdict", reflex: "r", hash: "h", identity: "deadbeef01234567", reason: "old", session: "s0" })}\n`;
    const filler = `${JSON.stringify({ ts: 2, kind: "prompt", text: "p".repeat(250), session: "s1" })}\n`;
    writeFileSync(path1, verdict + filler.repeat(30)); // > 8 KiB

    const log1 = openLog(h1, "legacy1", { maxBytes: 2048, maxFiles: 3 });
    log1.append({ ts: 3, kind: "prompt", text: "after-migration" });

    const files1 = readdirSync(join(h1, "log")).filter((f) => f.endsWith(".jsonl"));
    expect(files1.length).toBeLessThanOrEqual(3);
    for (const f of files1) expect(statSync(join(h1, "log", f)).size).toBeLessThanOrEqual(2048);
    expect(readPool(h1).errors).toEqual([]);
    expect(poolVerdicts(h1, new Map()).identities.has("deadbeef01234567")).toBe(true);

    // Part B: real >64 MiB legacy cliff file with verdict at byte 0
    const h2 = makeTemp("reflex-mig-64m-");
    mkdirSync(join(h2, "log"), { recursive: true });
    const path2 = join(h2, "log", "legacy64.jsonl");
    writeFileSync(path2, verdict);
    const bigLine = `${JSON.stringify({ ts: 10, kind: "prompt", text: "m".repeat(280), session: "s1" })}\n`;
    const bigBlock = bigLine.repeat(20_000); // ~6.6 MiB
    for (let i = 0; i < 11; i++) appendFileSync(path2, bigBlock); // ~72 MiB > 64 MiB
    expect(statSync(path2).size).toBeGreaterThan(64 * MiB);
    expect(readPool(h2).errors.some((e) => e.includes("exceeds 64 MiB"))).toBe(true);

    const log2 = openLog(h2, "legacy64"); // default 16 MiB, maxFiles 4
    log2.append({ ts: 20, kind: "prompt", text: "recovered-from-cliff" });

    const files2 = readdirSync(join(h2, "log")).filter((f) => f.endsWith(".jsonl"));
    expect(files2.length).toBeLessThanOrEqual(4);
    for (const f of files2) expect(statSync(join(h2, "log", f)).size).toBeLessThanOrEqual(16 * MiB);
    const pool2 = readPool(h2);
    expect(pool2.errors).toEqual([]);
    expect(pool2.rows.some((r) => r.kind === "verdict" && r.identity === "deadbeef01234567")).toBe(true);
    expect(poolVerdicts(h2, new Map()).identities.has("deadbeef01234567")).toBe(true);
  }, 30_000);

  test("8. deduplicates verdicts present in both retained rotated segments and tombstones.json", () => {
    const h = makeTemp("reflex-dedup-");
    const log = openLog(h, "dedup", { maxBytes: 600, maxFiles: 4 });
    log.append({ ts: 100, kind: "verdict", reflex: "r1", hash: "h1", identity: "0011223344556677", reason: "not helping", session: "s1" });
    // Trigger exactly 1 rotation so the rotated segment still retains the verdict AND tombstones.json also holds it
    for (let i = 0; i < 2; i++) {
      log.append({ ts: 200 + i, kind: "prompt", text: "d".repeat(200), session: "s1" });
    }
    const files = readdirSync(join(h, "log")).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(2);
    expect(existsSync(join(h, "tombstones.json"))).toBe(true);

    const ownRows = log.read();
    expect(ownRows.filter((r) => r.kind === "verdict" && r.identity === "0011223344556677")).toHaveLength(1);
    const poolRows = readPool(h).rows;
    expect(poolRows.filter((r) => r.kind === "verdict" && r.identity === "0011223344556677")).toHaveLength(1);
    expect(deletedLines(ownRows)).toHaveLength(2); // header + 1 verdict line
    expect(sinceLines(ownRows, 50)).toEqual(["since last view (1970-01-01): 0 fire(s), 0 session(s), 1 rule(s) deleted"]);

    // Subsequent verdict appended after tombstones.json exists syncs immediately without duplicating
    log.append({ ts: 300, kind: "verdict", reflex: "r2", hash: "h2", identity: "8899aabbccddeeff", reason: "also bad", session: "s2" });
    const tombIndex = JSON.parse(readFileSync(join(h, "tombstones.json"), "utf8")) as { tombstones: Array<{ identity: string }> };
    expect(tombIndex.tombstones.map((t) => t.identity).sort()).toEqual(["0011223344556677", "8899aabbccddeeff"]);
    expect(log.read().filter((r) => r.kind === "verdict")).toHaveLength(2);
    expect(readPool(h).rows.filter((r) => r.kind === "verdict")).toHaveLength(2);
  });

  test("9. preserves unrotated conformance compatibility (no premature tombstones.json, foreign logDir isolated)", () => {
    const h = makeTemp("reflex-conf-");
    mkdirSync(join(h, "learned"), { recursive: true });
    const log = openLog(h, "small");
    log.append({ ts: 1, kind: "verdict", reflex: "r", hash: "h", identity: "abc123", reason: "bad", session: "s" });

    // Never rotated -> tombstones.json must NOT be created
    expect(readdirSync(h).sort()).toEqual(["learned", "log"]);
    expect(readPool(h).errors).toEqual([]);
    const cursor: VerdictCursor = new Map();
    expect([...poolVerdicts(h, cursor).identities]).toEqual(["abc123"]);

    // Deleting an unrotated log forgets its unindexed verdict
    rmSync(log.path);
    expect(poolVerdicts(h, cursor).identities.size).toBe(0);

    // Foreign logDir override does NOT read <home>/tombstones.json
    const foreign = makeTemp("reflex-foreign-log-");
    writeFileSync(join(h, "tombstones.json"), JSON.stringify({
      version: 1,
      tombstones: [{ identity: "home-only", project: "p", reflex: "r", hash: "h", reason: "bad", ts: 1 }],
    }));
    writeFileSync(join(foreign, "other.jsonl"), `${JSON.stringify({ ts: 1, kind: "verdict", reflex: "r", hash: "h", identity: "foreign-id" })}\n`);
    expect([...poolVerdicts(h, new Map(), foreign).identities]).toEqual(["foreign-id"]);
    expect(readPool(h, foreign).rows.some((r) => r.kind === "verdict" && r.identity === "home-only")).toBe(false);
  });

  test("10. fails closed on malformed, symlinked, or oversized tombstones.json without overwriting or deleting verdict segments", () => {
    const h = makeTemp("reflex-corrupt-");
    const rootA = makeTemp("reflex-corrupt-a-");
    const rootB = makeTemp("reflex-corrupt-b-");
    const keyA = projectKey(rootA);
    const keyB = projectKey(rootB);

    const log = openLog(h, keyA, { maxBytes: 500, maxFiles: 1 });
    log.append({ ts: 1, kind: "verdict", reflex: "r", hash: "h", identity: "keep-me-safe", reason: "bad", session: "s1" });
    // Corrupt tombstones.json before rotation
    const tombPath = join(h, "tombstones.json");
    writeFileSync(tombPath, "{corrupt");

    // Appending past maxBytes must NOT throw, must NOT overwrite corrupt tombstones.json, and must NOT delete verdict-bearing segment
    expect(() => log.append({ ts: 2, kind: "prompt", text: "x".repeat(450), session: "s1" })).not.toThrow();
    expect(() => log.append({ ts: 3, kind: "prompt", text: "y".repeat(450), session: "s1" })).not.toThrow();
    expect(readFileSync(tombPath, "utf8")).toBe("{corrupt");
    expect(() => log.read()).not.toThrow();
    const segs = readdirSync(join(h, "log")).filter((f) => f.endsWith(".jsonl"));
    expect(segs.some((f) => readFileSync(join(h, "log", f), "utf8").includes("keep-me-safe"))).toBe(true);

    // readPool & poolVerdicts fail closed on corrupt JSON
    expect(readPool(h).errors.some((e) => e.includes("tombstones.json"))).toBe(true);
    expect(poolVerdicts(h, new Map()).errors.some((e) => e.includes("tombstones.json"))).toBe(true);

    // globalProposals fails closed (returns []) when tombstones.json is corrupt
    const ruleText = learnedLesson(keyA, "Error: missing dep", "Fixed by: `pnpm install`.");
    for (const [k, r] of [[keyA, rootA], [keyB, rootB]] as const) {
      mkdirSync(join(h, "learned", k), { recursive: true });
      writeFileSync(join(h, "learned", k, "dep.md"), ruleText);
      const parsed = parseRule(ruleText, join(h, "learned", k, "dep.md"), "project");
      const l = openLog(h, k);
      for (const row of fireAndOutcomeRows(parsed, `${k}-t`, "treated", true, 1000, r)) l.append(row);
      for (const row of fireAndOutcomeRows(parsed, `${k}-c`, "control", false, 2000, r)) l.append(row);
    }
    expect(globalProposals({ home: h, config: { ...DEFAULT_CONFIG, outcomeMinSamples: 1 }, existing: [] })).toEqual([]);

    // Invalid schema entry in tombstones.json fails closed
    writeFileSync(tombPath, JSON.stringify({ version: 1, tombstones: [{ identity: 123 }] }));
    expect(readPool(h).errors.some((e) => e.includes("tombstones.json"))).toBe(true);
    expect(poolVerdicts(h, new Map()).errors.some((e) => e.includes("tombstones.json"))).toBe(true);

    // Oversized tombstones.json fails closed
    writeFileSync(tombPath, `{"version":1,"tombstones":[],"pad":"${"a".repeat(16 * MiB + 100)}"}`);
    expect(readPool(h).errors.some((e) => e.includes("tombstones.json"))).toBe(true);
    expect(poolVerdicts(h, new Map()).errors.some((e) => e.includes("tombstones.json"))).toBe(true);

    // Symlinked tombstones.json fails closed and is never overwritten
    if (canLink) {
      const outside = makeTemp("reflex-outside-");
      const target = join(outside, "real-tombstones.json");
      writeFileSync(target, JSON.stringify({ version: 1, tombstones: [] }));
      rmSync(tombPath);
      symlinkSync(target, tombPath);
      expect(lstatSync(tombPath).isSymbolicLink()).toBe(true);
      expect(readPool(h).errors.some((e) => e.includes("tombstones.json"))).toBe(true);
      expect(poolVerdicts(h, new Map()).errors.some((e) => e.includes("tombstones.json"))).toBe(true);
      log.rotate();
      expect(lstatSync(tombPath).isSymbolicLink()).toBe(true);
    }
  });

  test("11. tolerates CRLF line endings and torn trailing lines during rotation, split, and reads", () => {
    const h = makeTemp("reflex-crlf-");
    mkdirSync(join(h, "log"), { recursive: true });
    const dayStart = Date.parse("2024-01-01T00:00:00.000Z");
    const root = makeTemp("reflex-crlf-root-");
    const logPath = join(h, "log", "crlfproj.jsonl");
    const rows: LogRow[] = [
      { ts: dayStart + 10, kind: "session", project: "crlfproj", host: "omp", session: "s1", root, active: 1, shadow: 0 },
      { ts: dayStart + 20, kind: "verdict", reflex: "r", hash: "h", identity: "crlf-id-1", reason: "bad", session: "s1", root },
      { ts: dayStart + 30, kind: "prompt", text: "p".repeat(250), session: "s1", root },
      { ts: dayStart + 40, kind: "prompt", text: "q".repeat(250), session: "s1", root },
      { ts: dayStart + 50, kind: "end", session: "s1", root },
    ];
    // Write with \r\n endings + a torn trailing line (no newline)
    writeFileSync(logPath, rows.map((r) => JSON.stringify(r)).join("\r\n") + '\r\n{"ts":99,"kind":"pro');

    const log = openLog(h, "crlfproj", { maxBytes: 500, maxFiles: 3 });
    log.append({ ts: dayStart + 60, kind: "prompt", text: "after-crlf" });

    expect(existsSync(join(h, "tombstones.json"))).toBe(true);
    expect(poolVerdicts(h, new Map()).identities.has("crlf-id-1")).toBe(true);
    expect(log.read().some((r) => r.kind === "verdict" && r.identity === "crlf-id-1")).toBe(true);

    // Clean CRLF multi-segment log also parses cleanly in readPool and exportHome
    const h2 = makeTemp("reflex-crlf-export-");
    mkdirSync(join(h2, "log"), { recursive: true });
    const l2 = openLog(h2, "crlfexp", { maxBytes: 400, maxFiles: 4 });
    writeFileSync(l2.path, `${JSON.stringify(rows[0])}\r\n${JSON.stringify({ ts: dayStart + 15, kind: "fired", reflex: "r", hash: "a".repeat(64), event: "prompt", action: "inject", shadow: false, delivered: true, snippet: "hi", session: "s1", root })}\r\n`);
    l2.rotate();
    writeFileSync(l2.path, `${JSON.stringify(rows[4])}\r\n`);
    expect(readPool(h2).errors).toEqual([]);
    const exp = exportHome(h2, "2024-01-01", dayStart + 3 * 86_400_000);
    expect(exp).toHaveLength(1);
    expect(exp[0]!.rules[0]).toMatchObject({ sessions: 1, fires: 1, delivered: 1 });
  });

  test("12. handles a single row larger than maxBytes without dropping rows or looping", () => {
    const h = makeTemp("reflex-bigrow-");
    const log = openLog(h, "bigrow", { maxBytes: 1024, maxFiles: 3 });
    // Single `result` row > 1024 bytes (via many extra valid fields or judges/forecast? No: `args` has 32 x 40 = 1280 chars!)
    const bigArgs = Array.from({ length: 32 }, (_, i) => `${String(i).padStart(2, "0")}_${"k".repeat(37)}`);
    log.append({ ts: 1, kind: "tool", tool: "bash", args: bigArgs, command: "cmd", session: "s1" });
    expect(statSync(log.path).size).toBeGreaterThan(1024);

    // Next append rotates the oversized single-row file cleanly without infinite loop
    log.append({ ts: 2, kind: "prompt", text: "second" });
    const files = readdirSync(join(h, "log")).filter((f) => f.endsWith(".jsonl"));
    expect(files).toHaveLength(2);
    expect(log.read().map((r) => r.ts)).toEqual([1, 2]);
    expect(readPool(h).errors).toEqual([]);

    // Pre-rotation split of a file containing a single line > maxBytes also emits that line intact in its own segment
    const h2 = makeTemp("reflex-bigsplit-");
    const log2 = openLog(h2, "bigsplit", { maxBytes: 1024, maxFiles: 4 });
    const bigLine = `${JSON.stringify({ ts: 10, kind: "tool", tool: "bash", args: bigArgs, command: "cmd", session: "s1" })}\n`;
    const smallLine = `${JSON.stringify({ ts: 20, kind: "prompt", text: "tail", session: "s1" })}\n`;
    writeFileSync(log2.path, smallLine + bigLine + smallLine);
    log2.rotate();
    const files2 = readdirSync(join(h2, "log")).filter((f) => f.endsWith(".jsonl"));
    expect(files2.length).toBeGreaterThanOrEqual(2);
    expect(log2.read().map((r) => r.ts)).toEqual([20, 10, 20]);
    expect(readPool(h2).errors).toEqual([]);
  });

  test("13. reflex-report.mjs ignores symlinked and broken-symlink segments in default and --project modes", async () => {
    if (!canLink) return;
    const h = makeTemp("reflex-report-sym-");
    const logDir = join(h, "log");
    mkdirSync(logDir, { recursive: true });

    writeFileSync(
      join(logDir, "proj.jsonl"),
      `${JSON.stringify({ ts: 1000, kind: "fired", reflex: "legit-rule", hash: "a".repeat(64), event: "prompt", action: "inject", shadow: false, delivered: true, snippet: "ok", session: "s1" })}\n`,
    );
    const outsideSecret = join(h, "outside_secret.jsonl");
    writeFileSync(
      outsideSecret,
      `${JSON.stringify({ ts: 1001, kind: "fired", reflex: "SECRET_OUTSIDE_SYMLINK", hash: "b".repeat(64), event: "prompt", action: "inject", shadow: false, delivered: true, snippet: "secret", session: "s2" })}\n`,
    );
    symlinkSync(outsideSecret, join(logDir, "proj.1700000000000-0001.jsonl"));
    symlinkSync(join(h, "does-not-exist.jsonl"), join(logDir, "proj.1700000000000-0002.jsonl"));
    symlinkSync(join(h, "does-not-exist-2.jsonl"), join(logDir, "symproj.1700000000000-0001.jsonl"));

    const reportSandbox = makeTemp("reflex-report-sym-bin-");
    mkdirSync(join(reportSandbox, "scripts"), { recursive: true });
    mkdirSync(join(reportSandbox, "dist"), { recursive: true });
    const sourceScript = resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/reflex-report.mjs");
    const sandboxScript = join(reportSandbox, "scripts", "reflex-report.mjs");
    copyFileSync(sourceScript, sandboxScript);
    const built = await Bun.build({
      entrypoints: [resolve(dirname(sourceScript), "../src/loop/report.ts")],
      outdir: join(reportSandbox, "dist"),
      naming: "reflex-report.js",
      target: "node",
    });
    expect(built.success).toBe(true);

    for (const args of [
      ["--home", h, "--json"],
      ["--home", h, "--project", "proj", "--json"],
      ["--log-dir", logDir, "--json"],
    ]) {
      const res = spawnSync(process.execPath, [sandboxScript, ...args], { encoding: "utf8" });
      expect(res.status).toBe(0);
      expect(res.stderr).toBe("");
      const parsed = JSON.parse(res.stdout) as { projects: number; reflexes: Array<{ id: string }> };
      expect(parsed.projects).toBe(1);
      expect(parsed.reflexes.map((r) => r.id)).toEqual(["legit-rule"]);
    }
  });

  test("14. openLog rejects traversal and invalid projectKeys without writing outside <home>/log", () => {
    const h = makeTemp("reflex-trav-");
    for (const badKey of ["../escaped_key", "..\\escaped_win", "a/b", "a\\b", "", ".", "..", ".hidden", "bad\0key"]) {
      const handle = openLog(h, badKey);
      expect(handle.path).toBe("");
      expect(() => handle.append({ ts: 1, kind: "prompt", text: "should-not-write" })).not.toThrow();
      expect(() => handle.rotate()).not.toThrow();
      expect(handle.read()).toEqual([]);
    }
    expect(existsSync(join(h, "escaped_key.jsonl"))).toBe(false);
    expect(existsSync(join(h, "log"))).toBe(false);
  });

  test("15. readProjectLogs and openLog.append fail gracefully without throwing on unreadable paths", () => {
    if (process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0)) return;
    const h = makeTemp("reflex-unreadable-");
    const log = openLog(h, "readonly");
    log.append({ ts: 1, kind: "prompt", text: "initial" });
    chmodSync(log.path, 0o444);
    try {
      expect(() => log.append({ ts: 2, kind: "prompt", text: "blocked-by-mode" })).not.toThrow();
    } finally {
      chmodSync(log.path, 0o600);
    }

    const logDir = join(h, "log");
    chmodSync(logDir, 0o000);
    try {
      const res = readProjectLogs(h, "readonly");
      expect(res.err).toBe("project log directory is unreadable");
      expect(res.rows).toEqual([]);
      expect(res.hasFiles).toBe(false);
    } finally {
      chmodSync(logDir, 0o700);
    }
  });
});
