import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { identityDigest, renderLearned } from "../../src/loop/learn.ts";
import { parseReflex } from "../../src/core/parse.ts";

// Spawns the real seed CLI against temp homes and synthetic OMP session dirs only —
// the real ~/.reflex and the real session store are never read or written.
const script = resolve(dirname(import.meta.path), "..", "..", "scripts", "seed-harness.ts");
const root = mkdtempSync(join(tmpdir(), "seed-harness-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(...flags: string[]) {
  for (const exe of [process.execPath, "node"]) {
    const r = spawnSync(exe, [script, ...flags], { encoding: "utf8", timeout: 120_000 });
    if (!r.error) return r;
  }
  throw new Error("no runtime found to spawn the seed script");
}

/** Validated-rule file, byte-identical in shape to what `harvest --admit --emit` writes. */
const seedFile = (i: number, lane?: string) =>
  renderLearned(
    { on: "result", field: "text", source: `^seed error number ${i}`, body: `Seed lesson ${i}: do the right thing.`, ts: Date.UTC(2026, 9, 18) + i, tool: "distill", sig: `seed error number ${i}` },
    "eval",
    lane,
  );

const seedDirWith = (names: string[], contents: string[]) => {
  const dir = join(root, `seed-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  names.forEach((n, i) => writeFileSync(join(dir, n), contents[i]!));
  return dir;
};

/** An empty sessions dir: no pool reaches the ≥4-session bar, so no deltas are mined. */
const emptyCorpus = () => {
  const dir = join(root, `corpus-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const tempHome = () => {
  const dir = join(root, `home-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(dir, "learned", "_harness"), { recursive: true });
  return dir;
};

const harnessFiles = (home: string) => readdirSync(join(home, "learned", "_harness")).filter((f) => f.endsWith(".md")).sort();

// ---------------------------------------------------------------- seed import

test("seed: imports validated rule files into the explicit harness home as-is", () => {
  const home = tempHome();
  const seed = seedDirWith(["lesson-a.md", "lesson-b.md"], [seedFile(1), seedFile(2)]);
  const r = run("--home", home, "--seed", seed, "--dir", emptyCorpus());
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("2 imported");
  expect(harnessFiles(home)).toEqual(["lesson-a.md", "lesson-b.md"]);
  expect(readFileSync(join(home, "learned", "_harness", "lesson-a.md"), "utf8")).toBe(seedFile(1));
  const parsed = parseReflex(readFileSync(join(home, "learned", "_harness", "lesson-a.md"), "utf8"), join(home, "learned", "_harness", "lesson-a.md"), "harness");
  expect(!("message" in parsed) && parsed.learned === true && parsed.once === "session" && parsed.state === "shadow" && parsed.learnedLane === undefined).toBe(true);
});

test("seed: refuses to run without an explicit --home and --seed (the real home is never implicit)", () => {
  const seed = seedDirWith(["lesson-a.md"], [seedFile(1)]);
  for (const flags of [["--seed", seed], ["--home", tempHome()]]) {
    const r = run(...flags, "--dir", emptyCorpus());
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("--home and --seed are required");
  }
});

test("seed: rejects files that are not lane-less shadow once-per-session learned injects", () => {
  const home = tempHome();
  const seed = seedDirWith(
    ["active.md", "turn.md", "nofooter.md", "lanned.md", "guard.md", "malformed.md", "good.md"],
    [
      seedFile(1).replace("state: shadow", "state: active"),
      seedFile(2).replace("once: session", "once: turn"),
      seedFile(3).split("\n").slice(0, -2).join("\n"), // strip the learned footer
      seedFile(4, "ab12cd34"),
      seedFile(6).replace("do: inject", "do: block"),
      "not a frontmatter rule",
      seedFile(5),
    ],
  );
  const r = run("--home", home, "--seed", seed, "--dir", emptyCorpus());
  expect(r.status).toBe(1);
  for (const bad of ["active.md", "turn.md", "nofooter.md", "lanned.md", "guard.md", "malformed.md"]) expect(r.stdout).toContain(bad);
  expect(r.stdout).toContain("1 imported");
  expect(r.stdout).toContain("6 rejected");
  expect(harnessFiles(home)).toEqual(["good.md"]);
});

test("seed: a pooled outcome verdict refuses the same identity, not the whole batch", () => {
  const home = tempHome();
  const victim = seedFile(1);
  const parsed = parseReflex(victim, "victim.md", "harness");
  if ("message" in parsed) throw new Error(parsed.message);
  const identity = identityDigest(parsed);
  mkdirSync(join(home, "log"), { recursive: true });
  writeFileSync(
    join(home, "log", "some-project.jsonl"),
    `${JSON.stringify({ ts: 1, kind: "session", project: "some-project", active: 0, shadow: 0 })}\n${JSON.stringify({ ts: 2, kind: "verdict", reflex: "victim.md", hash: "x", identity, reason: "outcome: control recovered", session: "s1" })}\n`,
  );
  const seed = seedDirWith(["victim.md", "fine.md"], [victim, seedFile(2)]);
  const r = run("--home", home, "--seed", seed, "--dir", emptyCorpus());
  expect(r.status).toBe(1);
  expect(r.stdout).toContain("victim.md");
  expect(r.stdout).toContain("verdict");
  expect(r.stdout).toContain("1 imported");
  expect(harnessFiles(home)).toEqual(["fine.md"]);
});

test("seed: re-running imports nothing new and never rewrites existing files", () => {
  const home = tempHome();
  const seed = seedDirWith(["lesson-a.md", "lesson-b.md"], [seedFile(1), seedFile(2)]);
  const dir = emptyCorpus();
  expect(run("--home", home, "--seed", seed, "--dir", dir).status).toBe(0);
  const before = harnessFiles(home).map((f) => readFileSync(join(home, "learned", "_harness", f), "utf8"));
  const r = run("--home", home, "--seed", seed, "--dir", dir);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("0 imported");
  expect(r.stdout).toContain("2 already present");
  expect(harnessFiles(home).map((f) => readFileSync(join(home, "learned", "_harness", f), "utf8"))).toEqual(before);
});

test("seed: a linked harness directory is refused, nothing is written through it", () => {
  const home = tempHome();
  rmSync(join(home, "learned", "_harness"), { recursive: true });
  const through = join(home, "elsewhere");
  mkdirSync(through, { recursive: true });
  symlinkSync(through, join(home, "learned", "_harness"), "junction");
  const seed = seedDirWith(["lesson-a.md"], [seedFile(1)]);
  const r = run("--home", home, "--seed", seed, "--dir", emptyCorpus());
  expect(r.status).toBe(1);
  expect(r.stdout.toLowerCase()).toMatch(/link|refus/);
  expect(readdirSync(through).filter((f) => f.endsWith(".md"))).toEqual([]);
});

// ------------------------------------------------------- pooled delta mining

/** One OMP session whose `deploy` call fails without `force` and recovers with it. */
function deltaSession(name: string, cwd: string, start: number, recovery: "works" | "fails") {
  const lines: object[] = [{ type: "session", id: name, cwd }];
  const at = (i: number) => new Date(start + i * 1000).toISOString();
  const tool = "deploy";
  let call = 0;
  const toolCall = (args: Record<string, string>) => lines.push({ type: "message", timestamp: at(call), message: { role: "assistant", content: [{ type: "toolCall", id: `c${name}-${call++}`, name: tool, arguments: args }] } });
  const result = (error: boolean, text: string) => lines.push({ type: "message", timestamp: at(call), message: { role: "toolResult", toolName: tool, toolCallId: `c${name}-${call - 1}`, isError: error, content: [{ type: "text", text }] } });
  toolCall({ project: "api" });
  result(true, "Error: deployment locked by another run");
  toolCall({ project: "api", force: "true" });
  result(recovery === "fails", recovery === "works" ? "deployed" : "Error: deployment locked by another run");
  return { name, text: lines.map((l) => JSON.stringify(l)).join("\n") + "\n" };
}

function deltaCorpus(sessionPlans: ("works" | "fails")[]) {
  const dir = join(root, `dcorpus-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  sessionPlans.forEach((recovery, i) => {
    const { name, text } = deltaSession(`s${i + 1}`, dir, Date.UTC(2026, 0, 1) + i * 60_000, recovery);
    const path = join(dir, `${name}.jsonl`);
    writeFileSync(path, text);
    const t = Date.UTC(2026, 0, 1) + i * 60_000;
    utimesSync(path, new Date(t), new Date(t));
  });
  return dir;
}

test("delta: mines the pooled argument delta, admits it on the validation half, seeds it shadow", () => {
  const home = tempHome();
  const seed = seedDirWith(["lesson-a.md"], [seedFile(1)]);
  // 5 sessions: train s1–s3 (delta evidence in 3), held s4 (validation: recovery works → helpful), s5 (test half)
  const corpus = deltaCorpus(["works", "works", "works", "works", "works"]);
  const r = run("--home", home, "--seed", seed, "--dir", corpus, "--limit", "50");
  expect(r.status).toBe(0);
  expect(r.stdout).toMatch(/delta admit \+ 1f 1h 0w/);
  expect(r.stdout).toMatch(/delta test-half: fires=1 helpful=1 wrong=0/);
  const deltaFiles = harnessFiles(home).filter((f) => f !== "lesson-a.md");
  expect(deltaFiles.length).toBe(1);
  const content = readFileSync(join(home, "learned", "_harness", deltaFiles[0]!), "utf8");
  expect(content).toContain("This error was resolved by adding `force`");
  expect(content).toContain("state: shadow");
  expect(content).not.toContain("lane=");
});

test("delta: a delta judged wrong on the validation half is not admitted", () => {
  const home = tempHome();
  // train s1–s2 (delta in 2 sessions — the #47 floor), validation s3 applies the delta and fails
  const corpus = deltaCorpus(["works", "works", "fails", "works"]);
  const r = run("--home", home, "--seed", seedDirWith(["lesson-a.md"], [seedFile(1)]), "--dir", corpus, "--limit", "50");
  expect(r.status).toBe(0);
  expect(r.stdout).toMatch(/delta admit - 1f 0h 1w/);
  expect(harnessFiles(home)).toEqual(["lesson-a.md"]);
});
