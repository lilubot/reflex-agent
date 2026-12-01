import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Outcome, UsageComparison } from "../../src/loop/outcome";
import type { LogRow } from "../../src/types";

// Spawns the real script under node (falls back to the bun binary if node is
// not on PATH) against a synthetic log in a temp home.
const sourceScript = resolve(dirname(import.meta.path), "..", "..", "scripts", "reflex-report.mjs");
const home = mkdtempSync(join(tmpdir(), "reflex-report-"));
const script = join(home, "scripts", "reflex-report.mjs");
beforeAll(async () => {
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(sourceScript, script);
  const built = await Bun.build({
    entrypoints: [resolve(dirname(sourceScript), "../src/loop/report.ts")],
    outdir: join(home, "dist"), naming: "reflex-report.js", target: "node",
  });
  if (!built.success) throw new Error(`report runtime build failed: ${built.logs.join("\n")}`);
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const L = [
  { ts: 1000, kind: "session", project: "p1", active: 3, shadow: 0 },
  { ts: 1100, kind: "prompt", text: "run stuff" },
  { ts: 1150, kind: "fired", reflex: "ask-me", hash: "ccc", event: "tool", action: "ask", shadow: false, delivered: true, snippet: "ask user" },
  { ts: 1160, kind: "override", reflex: "ask-me", hash: "ccc" },
  { ts: 1200, kind: "tool", tool: "bash", command: "echo 1" },
  { ts: 1250, kind: "fired", reflex: "block-echo", hash: "aaa", event: "tool", action: "block", shadow: false, delivered: true, snippet: "no echo" },
  { ts: 1300, kind: "tool", tool: "bash", command: "echo 2" }, // same prefix re-issued -> block 1 not held
  { ts: 1400, kind: "tool", tool: "bash", command: "ls -la" },
  { ts: 1450, kind: "fired", reflex: "block-echo", hash: "aaa", event: "tool", action: "block", shadow: false, delivered: true, snippet: "no echo" },
  { ts: 1500, kind: "tool", tool: "bash", command: "pwd" },
  { ts: 1600, kind: "tool", tool: "bash", command: "whoami" },
  { ts: 1700, kind: "tool", tool: "bash", command: "date" }, // next 3 after block 2: clean -> held
  { ts: 1800, kind: "fired", reflex: "watch-only", hash: "ddd", event: "prompt", action: "inject", shadow: true, delivered: false, snippet: "watch" },
  { ts: 1900, kind: "fired", reflex: "handoff-check", hash: "bbb", event: "stop", action: "block", shadow: false, delivered: true, snippet: "report" },
  { ts: 2000, kind: "prompt", text: "Follow-up: complete" }, // continued + matched the optional follow-up pattern
];

interface ReportRow {
  id: string;
  hash: string;
  matches: number;
  delivered: number;
  shadow: number;
  ask: number;
  overrides: number;
  toolBlocks: { delivered: number; compliant: number };
  stopBlocks: { delivered: number; continued: number };
  followupGiven: number | null;
  repeatedDeliveries: { sessions: number; extra: number };
  outcome: (Outcome & { session_exposure: UsageComparison }) | null;
}

function run(...extra: string[]) {
  for (const exe of ["node", process.execPath]) {
    const r = spawnSync(exe, [script, ...extra, "--home", home], { encoding: "utf8" });
    if (!r.error) return r;
  }
  throw new Error("no node runtime found on PATH");
}

test("report: an unbuilt checkout exits 2 with the documented build instruction", () => {
  const unbuilt = join(home, "unbuilt", "scripts", "reflex-report.mjs");
  mkdirSync(dirname(unbuilt), { recursive: true });
  copyFileSync(sourceScript, unbuilt);
  const result = spawnSync(process.execPath, [unbuilt, "--home", home, "--json"], { encoding: "utf8" });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("run pnpm build");
  expect(result.stdout).toBe("");
});

test("report: repeated delivery counts and compliance proxy over a synthetic log", () => {
  mkdirSync(join(home, "log"), { recursive: true });
  // Trailing torn line on purpose: the report must tolerate malformed JSON.
  writeFileSync(join(home, "log", "p1.jsonl"), L.map((r) => JSON.stringify(r)).join("\n") + '\n{"ts":21');

  // JSON.parse is untyped; the fields below are asserted immediately, so one
  // deliberate cast at this boundary replaces per-row anys.
  const json = JSON.parse(run("--project", "p1", "--followup", "^Follow-up:", "--json").stdout) as unknown as { projects: number; reflexes: ReportRow[] };
  expect(json.projects).toBe(1);

  const be = json.reflexes.find((r) => r.id === "block-echo" && r.hash === "aaa");
  expect(be?.matches).toBe(2);
  expect(be?.delivered).toBe(2);
  expect(be?.repeatedDeliveries).toEqual({ sessions: 1, extra: 1 });
  expect(be?.toolBlocks).toEqual({ delivered: 2, compliant: 1 });

  const followup = json.reflexes.find((r) => r.id === "handoff-check");
  expect(followup?.stopBlocks).toEqual({ delivered: 1, continued: 1 });
  expect(followup?.followupGiven).toBe(1);

  const ask = json.reflexes.find((r) => r.id === "ask-me");
  expect(ask?.ask).toBe(1);
  expect(ask?.overrides).toBe(1);

  const shadow = json.reflexes.find((r) => r.id === "watch-only");
  expect(shadow?.shadow).toBe(1);
  expect(shadow?.delivered).toBe(0);

  const md = run("--project", "p1", "--followup", "^Follow-up:").stdout;
  expect(md).toContain("repeat/session");
  expect(md).toContain("1s/+1"); // extra deliveries, not a claim about once: session
  expect(md).toContain("block-echo");
});

function fixture(project: string, rows: readonly unknown[]) {
  mkdirSync(join(home, "log"), { recursive: true });
  writeFileSync(join(home, "log", `${project}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n"));
}

test("report: follow-up is opt-in and accepts a regex for any stop-block reflex", () => {
  fixture("optional", [
    { ts: 1000, kind: "fired", reflex: "review-check", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 1100, kind: "prompt", text: "Review: complete" },
  ]);
  const disabled = JSON.parse(run("--project", "optional", "--json").stdout) as { reflexes: ReportRow[] };
  expect(disabled.reflexes[0]?.followupGiven).toBeNull();
  const enabled = JSON.parse(run("--project", "optional", "--followup", "^Review: (complete|skipped)$", "--json").stdout) as { reflexes: ReportRow[] };
  expect(enabled.reflexes[0]?.followupGiven).toBe(1);
});

test("report: follow-up matches later tool commands, results, and prompts only", () => {
  fixture("texts", [
    { ts: 1000, kind: "fired", session: "command", reflex: "command-check", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 1100, kind: "tool", session: "command", command: "review record --complete" },
    { ts: 1200, kind: "result", session: "result", text: "Review: complete" }, // before the block does not count
    { ts: 1300, kind: "fired", session: "result", reflex: "result-check", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 1400, kind: "tool", session: "result", command: "review status" },
    { ts: 1500, kind: "result", session: "result", text: "Review: complete" },
    { ts: 1600, kind: "fired", session: "prompt", reflex: "prompt-check", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 1700, kind: "prompt", session: "prompt", text: "Review: complete" },
    { ts: 1750, kind: "prompt", session: "before", text: "Review: complete" },
    { ts: 1800, kind: "fired", session: "before", reflex: "before-check", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 1900, kind: "session", session: "before", text: "Review: complete" }, // other row kinds are not evidence
    { ts: 2000, kind: "fired", session: "shadow", reflex: "shadow-check", hash: "a", event: "stop", action: "block", delivered: false, shadow: true },
    { ts: 2100, kind: "prompt", session: "shadow", text: "Review: complete" },
    { ts: 2200, kind: "fired", session: "result-only", reflex: "result-only-check", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 2300, kind: "result", session: "result-only", text: "Review: complete" },
  ]);
  const json = JSON.parse(run("--project", "texts", "--followup", "^(review record --complete|Review: complete)$", "--json").stdout) as { reflexes: ReportRow[] };
  for (const id of ["command-check", "result-check", "prompt-check"]) {
    const row = json.reflexes.find((r) => r.id === id);
    expect(row?.followupGiven).toBe(1);
    expect(row?.stopBlocks).toEqual({ delivered: 1, continued: 1 });
  }
  expect(json.reflexes.find((r) => r.id === "before-check")?.followupGiven).toBe(0);
  expect(json.reflexes.find((r) => r.id === "shadow-check")?.followupGiven).toBe(0);
  const resultOnly = json.reflexes.find((r) => r.id === "result-only-check");
  expect(resultOnly?.followupGiven).toBe(1);
  expect(resultOnly?.stopBlocks).toEqual({ delivered: 1, continued: 0 });
});

test("report: follow-up does not cross legacy session boundaries or explicit session ids", () => {
  fixture("sessions", [
    { ts: 1000, kind: "session" },
    { ts: 1100, kind: "prompt", text: "Review: complete" },
    { ts: 1200, kind: "fired", reflex: "legacy-check", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 1300, kind: "session" },
    { ts: 1400, kind: "prompt", text: "Review: complete" },
    { ts: 1500, kind: "fired", session: "one", reflex: "explicit-check", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 1600, kind: "prompt", session: "two", text: "Review: complete" },
  ]);
  const json = JSON.parse(run("--project", "sessions", "--followup", "^Review: complete$", "--json").stdout) as { reflexes: ReportRow[] };
  for (const row of json.reflexes) {
    expect(row.followupGiven).toBe(0);
    expect(row.stopBlocks).toEqual({ delivered: 1, continued: 0 });
  }
});

test("report: invalid or missing follow-up patterns fail clearly", () => {
  for (const args of [["--followup", "["], ["--followup"], ["--followup", "--json"]]) {
    const result = run(...args);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--followup");
  }
});

test.each(["--home", "--project", "--since"])("report: %s requires an operand instead of silently broadening the report", (flag) => {
  for (const tail of [[], ["--json"]]) {
    const result = spawnSync(process.execPath, [script, flag, ...tail], {
      cwd: home, env: { REFLEX_HOME: home }, encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(flag);
  }
});


test("report: attributes runtime fired rows to the sole explicit session in their span", () => {
  fixture("mixed-runtime", [
    { ts: 1000, kind: "session" },
    { ts: 1100, kind: "prompt", session: "runtime-one", text: "start" },
    { ts: 1200, kind: "tool", session: "runtime-one", command: "echo first" },
    { ts: 1250, kind: "fired", reflex: "mixed-tool", hash: "a", event: "tool", action: "block", delivered: true },
    { ts: 1300, kind: "tool", session: "runtime-one", command: "echo again" },
    { ts: 1400, kind: "fired", reflex: "mixed-stop", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 1450, kind: "override", reflex: "mixed-stop", hash: "a" },
    { ts: 1500, kind: "result", session: "runtime-one", text: "Review: complete" },
    { ts: 1600, kind: "tool", session: "runtime-one", command: "review status" },
    { ts: 2000, kind: "session" },
    { ts: 2100, kind: "fired", reflex: "mixed-stop", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 2200, kind: "prompt", session: "runtime-two", text: "not reviewed" },
  ]);
  const json = JSON.parse(run("--project", "mixed-runtime", "--since", "1970-01-01T00:00:01.200Z", "--followup", "^Review: complete$", "--json").stdout) as { reflexes: ReportRow[] };
  expect(json.reflexes.find((r) => r.id === "mixed-tool")?.toolBlocks).toEqual({ delivered: 1, compliant: 0 });
  const stop = json.reflexes.find((r) => r.id === "mixed-stop");
  expect(stop?.followupGiven).toBe(1);
  expect(stop?.stopBlocks).toEqual({ delivered: 2, continued: 2 });
  expect(stop?.overrides).toBe(1);
  expect(stop?.repeatedDeliveries).toEqual({ sessions: 0, extra: 0 });
});

test("report: does not guess attribution when a span contains multiple explicit sessions", () => {
  fixture("ambiguous-runtime", [
    { ts: 1000, kind: "session" },
    { ts: 1100, kind: "prompt", session: "one", text: "start" },
    { ts: 1200, kind: "fired", reflex: "ambiguous-stop", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 1300, kind: "prompt", session: "two", text: "Review: complete" },
    { ts: 1400, kind: "fired", reflex: "ambiguous-stop", hash: "a", event: "stop", action: "block", delivered: true },
    { ts: 1500, kind: "fired", session: "one", reflex: "explicit-repeat", hash: "a", event: "prompt", action: "inject", delivered: true },
    { ts: 1600, kind: "fired", session: "two", reflex: "explicit-repeat", hash: "a", event: "prompt", action: "inject", delivered: true },
    { ts: 1700, kind: "fired", session: "one", reflex: "explicit-repeat", hash: "a", event: "prompt", action: "inject", delivered: true },
    { ts: 1800, kind: "fired", session: "two", reflex: "explicit-repeat", hash: "a", event: "prompt", action: "inject", delivered: true },
  ]);
  const json = JSON.parse(run("--project", "ambiguous-runtime", "--followup", "^Review: complete$", "--json").stdout) as { reflexes: ReportRow[] };
  const ambiguous = json.reflexes.find((r) => r.id === "ambiguous-stop");
  expect(ambiguous?.followupGiven).toBe(0);
  expect(ambiguous?.stopBlocks).toEqual({ delivered: 2, continued: 0 });
  expect(ambiguous?.delivered).toBe(2);
  expect(ambiguous?.repeatedDeliveries).toEqual({ sessions: 0, extra: 0 });
  const explicit = json.reflexes.find((r) => r.id === "explicit-repeat");
  expect(explicit?.delivered).toBe(4);
  expect(explicit?.repeatedDeliveries).toEqual({ sessions: 2, extra: 2 });
});

test("report: identical session ids in distinct project logs remain separate", () => {
  for (const project of ["shared-a", "shared-b"]) {
    fixture(project, [
      { ts: 1000, kind: "session" },
      { ts: 1100, kind: "prompt", session: "shared-session", text: "start" },
      { ts: 1200, kind: "fired", reflex: "cross-project-check", hash: "a", event: "prompt", action: "inject", delivered: true },
      { ts: 1300, kind: "fired", reflex: "cross-project-check", hash: "a", event: "prompt", action: "inject", delivered: true },
    ]);
  }
  const json = JSON.parse(run("--json").stdout) as { reflexes: ReportRow[] };
  const row = json.reflexes.find((r) => r.id === "cross-project-check");
  expect(row?.delivered).toBe(4);
  expect(row?.repeatedDeliveries).toEqual({ sessions: 2, extra: 2 });
});

test("report: recursive --log-dir keeps same-basename logs in distinct seats separate", () => {
  const seats = join(home, "seats");
  for (const seat of ["seat-a", "seat-b"]) {
    mkdirSync(join(seats, seat), { recursive: true });
    writeFileSync(join(seats, seat, "project.jsonl"), [
      { ts: 1000, kind: "session" },
      { ts: 1100, kind: "fired", reflex: "seat-block", hash: "a", event: "tool", action: "block", delivered: true },
    ].map((r) => JSON.stringify(r)).join("\n"));
  }
  const json = JSON.parse(run("--log-dir", seats, "--json").stdout) as { projects: number; reflexes: ReportRow[] };
  expect(json.projects).toBe(2);
  // One delivery per seat: basename-only prefixes would merge the seats into one repeated session (1s/+1).
  const row = json.reflexes.find((r) => r.id === "seat-block");
  expect(row?.delivered).toBe(2);
  expect(row?.repeatedDeliveries).toEqual({ sessions: 0, extra: 0 });
});

test("report: since keeps earlier tool context without counting earlier reflex rows", () => {
  for (const [project, command, compliant] of [
    ["cutoff-repeat", "echo again", 0],
    ["cutoff-clean", "pwd", 1],
  ] as const) {
    fixture(project, [
      { ts: 1000, kind: "session" },
      { ts: 1050, kind: "fired", reflex: "cutoff-block", hash: "a", event: "prompt", action: "inject", delivered: true },
      { ts: 1100, kind: "override", reflex: "cutoff-block", hash: "a" },
      { ts: 1200, kind: "tool", session: "cutoff-session", command: "echo first" },
      { ts: 1300, kind: "fired", reflex: "cutoff-block", hash: "a", event: "tool", action: "block", delivered: true },
      { ts: 1400, kind: "tool", session: "cutoff-session", command },
    ]);
    const json = JSON.parse(run("--project", project, "--since", "1970-01-01T00:00:01.250Z", "--json").stdout) as { reflexes: ReportRow[] };
    const row = json.reflexes[0];
    expect(row?.matches).toBe(1);
    expect(row?.delivered).toBe(1);
    expect(row?.overrides).toBe(0);
    expect(row?.repeatedDeliveries).toEqual({ sessions: 0, extra: 0 });
    expect(row?.toolBlocks).toEqual({ delivered: 1, compliant });
  }
});

test("report: a tool block without a same-session trigger is not counted compliant", () => {
  fixture("missing-trigger", [
    { ts: 1000, kind: "tool", session: "other", command: "echo unrelated" },
    { ts: 1100, kind: "fired", session: "orphan", reflex: "orphan-block", hash: "a", event: "tool", action: "block", delivered: true },
    { ts: 1200, kind: "tool", session: "orphan", command: "pwd" },
  ]);
  const json = JSON.parse(run("--project", "missing-trigger", "--json").stdout) as { reflexes: ReportRow[] };
  expect(json.reflexes[0]?.toolBlocks).toEqual({ delivered: 1, compliant: 0 });
});

const outcomeFixture = (id: string): { rows: LogRow[]; expect: Record<string, Outcome> } => {
  const cases = readFileSync(resolve(dirname(sourceScript), "../conformance/outcomes.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  const found = cases.find((row) => row.id === id);
  if (!found) throw new Error(`missing outcome fixture ${id}`);
  return found;
};

test("report: standalone Node scorer matches the shared five-per-arm outcome fixture", () => {
  const source = outcomeFixture("usage-treated-control-delta");
  fixture("usage", source.rows);
  const result = run("--project", "usage", "--json");
  expect(result.status).toBe(0);
  const json: { reflexes: ReportRow[] } = JSON.parse(result.stdout);
  const row = json.reflexes[0]!;
  const { session_exposure, ...scored } = row.outcome!;
  expect(scored).toEqual(source.expect["usage-h"]!);
  expect(session_exposure.cost_usd.delta).toBeCloseTo(-0.1);
  expect(session_exposure.cost_usd.treated_n).toBe(5);
  expect(session_exposure.cost_usd.control_n).toBe(5);
  expect(session_exposure.tokens_in.delta).toBe(-10);
  expect(session_exposure.elapsed_ms.delta).toBe(-1000);
  const text = run("--project", "usage").stdout;
  expect(text).toContain("-$0.1000 [actual]");
  expect(text).toContain("-1000ms");
  expect(text).toContain("Session exposure");
});

test("report: missing or insufficient price is unmeasured, not zero savings", () => {
  const source = outcomeFixture("usage-treated-control-delta");
  fixture("usage-missing", source.rows.filter((row) => row.kind !== "end" || row.session !== "t0"));
  const result = run("--project", "usage-missing", "--json");
  expect(result.status).toBe(0);
  const json: { reflexes: ReportRow[] } = JSON.parse(result.stdout);
  const row = json.reflexes[0]!;
  expect(row.outcome?.treated.n).toBe(5);
  expect(row.outcome?.session_exposure.cost_usd.treated_n).toBe(4);
  expect(row.outcome?.session_exposure.cost_usd.delta).toBeNull();
  expect(run("--project", "usage-missing").stdout).toContain("unmeasured");
});

test("report: reused writer ids in separate projects cannot share terminal bills", () => {
  const source = outcomeFixture("usage-first-fire-once");
  const isolated = join(home, "project-isolation");
  mkdirSync(join(isolated, "log"), { recursive: true });
  writeFileSync(join(isolated, "log", "open.jsonl"), source.rows.filter((row) => row.kind === "fired").map((row) => JSON.stringify(row)).join("\n"));
  writeFileSync(join(isolated, "log", "foreign.jsonl"), source.rows.filter((row) => row.kind === "end").map((row) => JSON.stringify(row)).join("\n"));
  const result = run("--home", isolated, "--json");
  expect(result.status).toBe(0);
  const json: { reflexes: ReportRow[] } = JSON.parse(result.stdout);
  expect(json.reflexes[0]?.outcome?.treated.usage).toBeUndefined();
});

test.each(["estimate", "mixed"] as const)("report: %s USD is labelled in text and structured comparisons", (basis) => {
  const source = outcomeFixture("usage-treated-control-delta");
  const rows = source.rows.map((row) => row.kind === "end" && (basis === "estimate" || row.session === "t0")
    ? { ...row, cost_basis: "estimate" } : row);
  fixture(`usage-${basis}`, rows);
  const result = run("--project", `usage-${basis}`, "--json");
  expect(result.status).toBe(0);
  const json: { reflexes: ReportRow[] } = JSON.parse(result.stdout);
  expect(json.reflexes[0]?.outcome?.treated.usage?.cost_basis).toBe(basis);
  expect(json.reflexes[0]?.outcome?.session_exposure.cost_usd.delta_basis).toBe(basis);
  expect(run("--project", `usage-${basis}`).stdout).toContain(`-$0.1000 [${basis}]`);
});

test("report: since selects fires without losing earlier trigger context", () => {
  fixture("usage-since", [
    { ts: 1, kind: "tool", tool: "bash", command: "uv task.py", call: "c", session: "s" },
    { ts: 2, kind: "fired", reflex: "r", hash: "since-h", event: "tool", action: "block", shadow: false, delivered: true, snippet: "hint", call: "c", session: "s" },
    { ts: 3, kind: "result", tool: "bash", call: "c", error: false, text: "ok", session: "s" },
    { ts: 4, kind: "end", cost_usd: 0.25, session: "s" },
  ]);
  const result = run("--project", "usage-since", "--since", "1970-01-01T00:00:00.002Z", "--json");
  expect(result.status).toBe(0);
  const json: { reflexes: ReportRow[] } = JSON.parse(result.stdout);
  expect(json.reflexes[0]?.outcome?.treated).toMatchObject({ n: 1, recovered: 1, usage: { cost_usd: { n: 1, sum: 0.25 } } });
});
