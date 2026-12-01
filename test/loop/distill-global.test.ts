import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReflex } from "../../src/core";
import { applyGlobal, brief, clusters, distilled, globalDir, globalProposals, identityDigest, openLog } from "../../src/loop";
import { DEFAULT_CONFIG, type LogRow } from "../../src/types";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  tmpDirs.length = 0;
});
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "reflex-dg-"));
  tmpDirs.push(d);
  return d;
};

let n = 0;
const run = (command: string, error: boolean, text: string, session = "s1"): LogRow[] => {
  const call = `d${++n}`;
  return [
    { ts: n, kind: "tool", tool: "bash", command, call, session },
    { ts: n, kind: "result", tool: "bash", error, text: error ? text : "ok", call, session },
  ];
};

describe("distill", () => {
  // a cluster must span two sessions (SPEC §10.3): the failure recurs in s2
  const rows = [
    ...run("tsc -p .", true, "error TS2307: Cannot find module './gen/api' (12)"),
    ...run("tsc -p .", true, "error TS2307: Cannot find module './gen/api' (40)", "s2"),
    ...run("pnpm codegen", false, ""),
  ];
  const opts = (learnedDir: string) => ({ learnedDir, key: "abc123def456", existing: [], rows });

  test("recurring uncovered failures become clusters; the brief carries evidence and the answer path", () => {
    const [c] = clusters(rows, { root: "/repo", existing: [] });
    expect(c).toMatchObject({ tool: "bash", count: 2, sessions: 2, failed: ["tsc -p ."], after: ["pnpm codegen"] });
    const text = brief([c!], "/home/.reflex/distill/k.json");
    expect(text).toContain(`## ${c!.id}`);
    expect(text).toContain("/home/.reflex/distill/k.json");
    expect(text).toContain("error TS2307");
  });

  test("a failure seen in one session only is not a cluster; clusters rank by sessions", () => {
    const storm = [1, 2, 3, 4].flatMap(() => run("make", true, "Error: storm"));
    const spread = [...run("lint", true, "Error: lint broke", "s1"), ...run("lint", true, "Error: lint broke", "s2"), ...run("lint", true, "Error: lint broke", "s3")];
    const list = clusters([...storm, ...rows, ...spread], { root: "/repo", existing: [] });
    expect(list.map((c) => [c.sig, c.sessions])).toEqual([
      ["error: lint broke", 3],
      ["error ts####: cannot find module api' (##)", 2], // path tokens keep their basename
    ]); // the 4-failure storm in one session is absent; 3 sessions outrank 2
  });

  test("a valid generalized entry becomes a shadow create; misses, broad tool rules, and junk are rejected", () => {
    const [c] = clusters(rows, { root: "/repo", existing: [] });
    const answer = JSON.stringify([
      { cluster: c!.id, on: "result", match: "TS2307: Cannot find module '\\./gen/", body: "Generated client is missing: run `pnpm codegen` first." },
      { cluster: c!.id, on: "result", match: "TS9999", body: "never matches the evidence" },
      { cluster: c!.id, on: "tool", match: "^(tsc|pnpm)", body: "would fire on its own remedy" },
      { cluster: "nope", on: "result", match: "x", body: "y" },
      { cluster: c!.id, on: "stop", match: "x", body: "y" },
    ]);
    const { proposals, problems } = distilled(answer, [c!], opts(temp()));
    expect(proposals).toHaveLength(1);
    const p = proposals[0];
    if (p?.kind !== "create") throw new Error("expected a create");
    const parsed = parseReflex(p.content, p.path, "project");
    if ("message" in parsed) throw new Error(parsed.message);
    expect(parsed).toMatchObject({ on: "result", state: "shadow", once: "session", body: "Generated client is missing: run `pnpm codegen` first." });
    expect(problems).toHaveLength(4);
    expect(problems.join("\n")).toContain("misses an example");
    expect(problems.join("\n")).toContain("successful follow-up");
    expect(problems.join("\n")).toContain("unknown cluster");
    expect(distilled("{not json", [c!], opts(temp())).problems[0]).toContain("not JSON");
  });

  test("a distilled matcher must hold across the whole log, not just its cluster's examples", () => {
    const [c] = clusters(rows, { root: "/repo", existing: [] });
    const ok = (command: string, text: string, session: string): LogRow[] => {
      const call = `d${++n}`;
      return [
        { ts: n, kind: "tool", tool: "bash", command, call, session },
        { ts: n, kind: "result", tool: "bash", error: false, text, call, session },
      ];
    };
    // passing output that quotes the error, and a tsc invocation that usually succeeds
    const log = [...rows, ...["s3", "s4", "s5"].flatMap((s) => [...ok("cat build.log", "old: error TS2307 in ./gen/api", s), ...ok("tsc --noEmit", "", s)])];
    const answer = JSON.stringify([
      { cluster: c!.id, on: "result", match: "TS2307", body: "Generated client is missing: run `pnpm codegen` first." },
      { cluster: c!.id, on: "tool", match: "^tsc\\b", body: "Run `pnpm codegen` before tsc." },
    ]);
    const { proposals, problems } = distilled(answer, [c!], { learnedDir: temp(), key: "abc123def456", existing: [], rows: log });
    expect(proposals).toEqual([]);
    expect(problems).toEqual([
      "entry 1: regex also matches success output (3/5)",
      "entry 2: regex matches commands that mostly succeed (3/5 succeeded)",
    ]);
    // judged against a log in which the failure only ever happened in one session
    const narrow = JSON.stringify([{ cluster: c!.id, on: "result", match: "TS2307", body: "Run codegen." }]);
    const oneSession = rows.filter((r) => "session" in r && r.session === "s1");
    expect(distilled(narrow, [c!], { learnedDir: temp(), key: "abc123def456", existing: [], rows: oneSession }).problems).toEqual([
      "entry 1: regex matches failures in 1 session(s) of the log; needs 2",
    ]);
  });

  test("a cluster an existing result rule already covers is not offered", () => {
    const [c] = clusters(rows, { root: "/repo", existing: [] });
    const { proposals } = distilled(JSON.stringify([{ cluster: c!.id, on: "result", match: "TS2307", body: "Run codegen." }]), [c!], opts(temp()));
    const p = proposals[0];
    if (p?.kind !== "create") throw new Error("expected a create");
    const rule = parseReflex(p.content, p.path, "project");
    if ("message" in rule) throw new Error(rule.message);
    expect(clusters(rows, { root: "/repo", existing: [rule] })).toEqual([]);
  });
});

describe("distilled — result rules keep their tool (#73)", () => {
  /** one failing call/result pair on an arbitrary tool */
  const call = (tool: string, command: string, text: string, session: string): LogRow[] => {
    const id = `d${++n}`;
    return [
      { ts: n, kind: "tool", tool, command, call: id, session },
      { ts: n, kind: "result", tool, error: true, text, call: id, session },
    ];
  };
  const TEXT = "Missing required argument: 'path'";

  test("#73 repro: two tools share one error text — neither entry imports; a tool-pure log still imports", () => {
    const rows = [
      ...call("order", "order menu", TEXT, "s1"),
      ...call("order", "order menu", TEXT, "s2"),
      ...call("write", "write cfg.json", TEXT, "s1"),
      ...call("write", "write cfg.json", TEXT, "s2"),
    ];
    const list = clusters(rows, { root: "/repo", existing: [] });
    expect(list.map((c) => c.tool).sort()).toEqual(["order", "write"]); // same signature, two tools
    const answer = JSON.stringify([
      { cluster: list.find((c) => c.tool === "order")!.id, on: "result", match: TEXT, body: "order() dropped a required arg: run menu first and copy the key." },
      { cluster: list.find((c) => c.tool === "write")!.id, on: "result", match: TEXT, body: "The write call omitted 'path': pass the destination explicitly." },
    ]);
    const { proposals, problems } = distilled(answer, list, { learnedDir: temp(), key: "abc123def456", existing: [], rows });
    expect(proposals).toEqual([]); // imports neither: each regex matches the other tool's failures 2/4
    expect(problems).toEqual([
      "entry 1: regex matches other tools' failures (2/4)",
      "entry 2: regex matches other tools' failures (2/4)",
    ]);
    // a single-tool entry is unaffected: same first entry against a log with only its tool's failures
    const pure = rows.filter((r) => !("tool" in r) || r.tool === "order");
    const one = JSON.stringify([JSON.parse(answer)[0]]);
    expect(distilled(one, clusters(pure, { root: "/repo", existing: [] }), { learnedDir: temp(), key: "abc123def456", existing: [], rows: pure }).proposals).toHaveLength(1);
  });

  test("the 10% tool-spread boundary: exactly 1/10 admits, 1/9 rejects", () => {
    const spread = (ownFailures: number): LogRow[] => [
      ...Array.from({ length: ownFailures }, (_, k) => call("order", "order menu", TEXT, k < 5 ? "s1" : "s2")).flat(),
      ...call("write", "write cfg.json", TEXT, "s1"),
    ];
    const entry = (rows: LogRow[]) => {
      const [c] = clusters(rows, { root: "/repo", existing: [] });
      return distilled(JSON.stringify([{ cluster: c!.id, on: "result", match: TEXT, body: "order() dropped a required arg." }]), [c!], { learnedDir: temp(), key: "abc123def456", existing: [], rows });
    };
    expect(entry(spread(9))).toMatchObject({ proposals: [{ kind: "create" }], problems: [] }); // 1/10 = exactly 10%: admissible
    expect(entry(spread(8))).toMatchObject({ proposals: [], problems: ["entry 1: regex matches other tools' failures (1/9)"] });
  });

  test("one matcher, two bodies: both entries are rejected and named; one matcher, one body: deduped, not conflicted", () => {
    const rows = [
      ...call("bash", "tsc -p .", "error TS2307: Cannot find module './gen/api'", "s1"),
      ...call("bash", "tsc -p .", "error TS2307: Cannot find module './gen/api'", "s2"),
      ...call("bash", "tsc --noEmit", "error TS2304: Cannot find module './types'", "s1"),
      ...call("bash", "tsc --noEmit", "error TS2304: Cannot find module './types'", "s2"),
    ];
    const list = clusters(rows, { root: "/repo", existing: [] });
    expect(list).toHaveLength(2); // same tool, two signatures
    const opts2 = { learnedDir: temp(), key: "abc123def456", existing: [], rows };
    const contested = distilled(JSON.stringify([
      { cluster: list[0]!.id, on: "result", match: "Cannot find module", body: "Run pnpm codegen first." },
      { cluster: list[1]!.id, on: "result", match: "text~Cannot find module ", body: "Check the import path for a typo." },
    ]), list, opts2);
    expect(contested.proposals).toEqual([]);
    expect(contested.problems).toEqual(["entries 1 and 2: same matcher with different bodies; both rejected"]);
    // same body twice is one rule (identity dedupe), not a conflict
    const twin = distilled(JSON.stringify([
      { cluster: list[0]!.id, on: "result", match: "Cannot find module", body: "Run pnpm codegen first." },
      { cluster: list[1]!.id, on: "result", match: "Cannot find module", body: "Run pnpm codegen first." },
    ]), list, opts2);
    expect(twin.proposals).toHaveLength(1);
    expect(twin.problems).toEqual([]);
  });

  test("an existing rule with the same matcher and a different body rejects the entry; the same body stays deduped", () => {
    const rule = parseReflex("---\non: result\nmatch: text~TS2307\ndo: inject\n---\nRun codegen first.\n", "text-ts2307.md", "project");
    if ("message" in rule) throw new Error(rule.message);
    const rows = [
      ...call("bash", "tsc -p .", "error TS2307: Cannot find module './gen/api'", "s1"),
      ...call("bash", "tsc -p .", "error TS2307: Cannot find module './gen/api'", "s2"),
    ];
    const [c] = clusters(rows, { root: "/repo", existing: [] });
    const opts2 = { learnedDir: temp(), key: "abc123def456", existing: [rule], rows };
    expect(distilled(JSON.stringify([{ cluster: c!.id, on: "result", match: "TS2307 ", body: "Different advice." }]), [c!], opts2)).toMatchObject({
      proposals: [],
      problems: ["entry 1: matcher already used by existing rule text-ts2307 with a different body"],
    });
    expect(distilled(JSON.stringify([{ cluster: c!.id, on: "result", match: "text~TS2307", body: "Run codegen first." }]), [c!], opts2)).toMatchObject({ proposals: [], problems: [] });
    // a multi-line existing body is the same advice once whitespace collapses: dropped, not republished
    const multi = parseReflex("---\non: result\nmatch: text~TS2307\ndo: inject\n---\nRun codegen\nfirst.\n", "text-ts2307.md", "project");
    if ("message" in multi) throw new Error(multi.message);
    expect(distilled(JSON.stringify([{ cluster: c!.id, on: "result", match: "TS2307", body: "Run codegen first." }]), [c!], { ...opts2, existing: [multi] })).toMatchObject({ proposals: [], problems: [] });
    // matchers compile case-insensitively, so a case variant of a loaded matcher is the same matcher
    const lower = parseReflex("---\non: result\nmatch: text~ts2307\ndo: inject\n---\nRun codegen first.\n", "text-ts2307-lower.md", "project");
    if ("message" in lower) throw new Error(lower.message);
    expect(distilled(JSON.stringify([{ cluster: c!.id, on: "result", match: "TS2307", body: "Install the module." }]), [c!], { ...opts2, existing: [lower] }).proposals).toEqual([]);
  });
});

describe("global — cross-project promotion", () => {
  const RULE = "---\non: result\nmatch: text~missing dep\ndo: inject\nonce: session\nstate: active\n---\nInstall the dep first.\n";
  /** a project with the learned rule and an outcome history: `won` = hint beat holdout */
  function project(home: string, key: string, won: boolean): void {
    const dir = join(home, "learned", key);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "dep.md"), RULE);
    const parsed = parseReflex(RULE, join(dir, "dep.md"), "project");
    if ("message" in parsed) throw new Error(parsed.message);
    const log = openLog(home, key);
    for (let i = 0; i < 6; i++) {
      const treated = i < 3;
      const recovered = treated === won;
      const session = `${key}-${i}`;
      const call = `${key}-fail-${i}`;
      log.append({ ts: i, kind: "tool", tool: "bash", command: "npm test", call, session });
      log.append({ ts: i, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call, session });
      log.append({
        ts: i, kind: "fired", reflex: "dep", hash: parsed.hash, event: "result", action: "inject",
        shadow: !treated, delivered: treated, ...(treated ? {} : { holdout: true }), snippet: "Install the dep first.",
        call, session,
      });
      for (const row of run("npm test", !recovered, "Error: missing dep", session)) log.append(row);
    }
  }
  const config = { ...DEFAULT_CONFIG, outcomeMinSamples: 3 };

  test("a rule that beat its holdout in two projects is proposed as an active pack rule and applies only there", () => {
    const home = temp();
    project(home, "aaaaaaaaaaaa", true);
    project(home, "bbbbbbbbbbbb", true);
    const proposals = globalProposals({ home, config, existing: [] });
    expect(proposals).toHaveLength(1);
    const p = proposals[0]!;
    expect(p.reason).toContain("2 projects");
    expect(p.path.startsWith(globalDir(home))).toBe(true);
    const outcome = applyGlobal(p, home);
    expect(outcome.status).toBe("applied");
    const written = parseReflex(readFileSync(p.path, "utf8"), p.path, "pack");
    if ("message" in written) throw new Error(written.message);
    expect(written).toMatchObject({ state: "active", do: "inject", body: "Install the dep first." });
    expect(globalProposals({ home, config, existing: [written] })).toEqual([]); // already published
    expect(applyGlobal({ ...p, path: join(home, "elsewhere.md") }, home).status).toBe("skipped");
    expect(existsSync(join(home, "elsewhere.md"))).toBe(false);
  });

  test("one winning project, or a project where the hint lost, is not enough", () => {
    const home = temp();
    project(home, "aaaaaaaaaaaa", true);
    project(home, "bbbbbbbbbbbb", false);
    expect(globalProposals({ home, config, existing: [] })).toEqual([]);
  });
});

describe("applyGlobal — linked ancestors", () => {
  test("a linked <home>/packs is refused before anything is created outside <home>", () => {
    const home = temp();
    const outside = temp();
    symlinkSync(outside, join(home, "packs"), "junction");
    const path = join(globalDir(home), "x.md");
    const content = "---\non: result\nmatch: text~boom\ndo: inject\nonce: session\n---\nRetry later.\n";
    expect(applyGlobal({ kind: "create", path, reason: "global", content }, home).status).toBe("skipped");
    expect(existsSync(join(outside, "learned"))).toBe(false);
  });
});

describe("distilled — tombstone ownership and lane", () => {
  const rooted = (root: string | undefined): LogRow[] =>
    ["a", "b"].flatMap((k, i): LogRow[] => [
      { ts: i, kind: "tool", tool: "bash", command: "tsc -p .", call: `k${k}`, session: `s${k}`, ...(root ? { root } : {}) },
      { ts: i, kind: "result", tool: "bash", error: true, text: "error TS2307: Cannot find module './gen/api'", call: `k${k}`, session: `s${k}`, ...(root ? { root } : {}) },
    ]);
  const answerFor = (id: string) => JSON.stringify([{ cluster: id, on: "result", match: "TS2307", body: "Run codegen first." }]);
  const run = (rows: LogRow[], extra: { rejectedRoot?: string; lane?: string } = {}) => {
    const [c] = clusters(rows, { root: "/B", existing: [] });
    return distilled(answerFor(c!.id), [c!], { learnedDir: "/l", key: "abc123def456", existing: [], rows, ...extra });
  };
  const verdictFrom = (root: string): LogRow => {
    const base = run(rooted("/B"));
    const p = base.proposals[0]!;
    if (p.kind !== "create") throw new Error("create expected");
    const r = parseReflex(p.content, p.path, "project");
    if ("message" in r) throw new Error(r.message);
    return { ts: 9, kind: "verdict", reflex: "x", hash: "h", identity: identityDigest(r), reason: "r", root };
  };

  test("worktree-local store ignores a sibling worktree's verdict; shared store honors it", () => {
    const rows = [...rooted("/B"), verdictFrom("/A")];
    expect(run(rows, { rejectedRoot: "/B" }).proposals).toHaveLength(1);
    expect(run(rows).proposals).toHaveLength(0);
    expect(run([...rooted("/B"), verdictFrom("/B")], { rejectedRoot: "/B" }).proposals).toHaveLength(0);
  });

  test("lane is stamped only on fully rooted evidence", () => {
    const stamped = (rows: LogRow[]) => {
      const p = run(rows, { lane: "abcd1234" }).proposals[0]!;
      return p.kind === "create" && p.content.includes("lane=abcd1234");
    };
    expect(stamped(rooted("/B"))).toBe(true);
    expect(stamped(rooted(undefined))).toBe(false);
  });
});

describe("distilled — the §10.3 gate measures only this worktree's own rows", () => {
  // one log per remote hash: a sibling worktree's rows share the file; ownRows splits by root
  const pair = (root: string, session: string, error: boolean, text: string): LogRow[] => {
    const call = `d${++n}`;
    return [
      { ts: n, kind: "tool", tool: "bash", command: "tsc -p .", call, session, root },
      { ts: n, kind: "result", tool: "bash", error, text, call, session, root },
    ];
  };
  const fail = (root: string, session: string) => pair(root, session, true, "error TS2307: Cannot find module './gen/api'");
  const answerFor = (id: string) => JSON.stringify([{ cluster: id, on: "result", match: "TS2307", body: "Run codegen first." }]);

  test("a sibling worktree's successes must not reject a valid entry", () => {
    const rows = [
      ...fail("/B", "sb1"),
      ...fail("/B", "sb2"),
      ...["sa1", "sa2", "sa3"].flatMap((s) => pair("/A", s, false, "old: error TS2307 in ./gen/api")),
    ];
    const [c] = clusters(rows, { root: "/B", existing: [] });
    const { proposals, problems } = distilled(answerFor(c!.id), [c!], { learnedDir: "/l", key: "abc123def456", existing: [], rows, root: "/B" });
    expect(problems).toEqual([]);
    expect(proposals).toHaveLength(1);
  });

  test("a sibling worktree's failures must not satisfy this worktree's session floor", () => {
    // the cluster was mined while both own sessions were logged; the log now holds one own session
    const [c] = clusters([...fail("/B", "sb1"), ...fail("/B", "sb2")], { root: "/B", existing: [] });
    const rows = [...fail("/B", "sb1"), ...fail("/A", "sa1"), ...fail("/A", "sa2")];
    const { proposals, problems } = distilled(answerFor(c!.id), [c!], { learnedDir: "/l", key: "abc123def456", existing: [], rows, root: "/B" });
    expect(proposals).toEqual([]);
    expect(problems).toEqual(["entry 1: regex matches failures in 1 session(s) of the log; needs 2"]);
  });

  test("distilled rejects machine-specific paths and usernames in match or body (#80)", () => {
    const rows = [
      ...fail("/B", "sb1"),
      ...fail("/B", "sb2"),
    ];
    const [c] = clusters(rows, { root: "/B", existing: [] });
    const answer = JSON.stringify([
      { cluster: c!.id, on: "result", match: "TS2307", body: "run C:/Users/x/tool.exe" },
      { cluster: c!.id, on: "result", match: "TS2307|/Users/x/gen", body: "Run `pnpm codegen`." },
      { cluster: c!.id, on: "result", match: "TS2307", body: "Run ~/bin/codegen." },
      { cluster: c!.id, on: "result", match: "TS2307", body: "Run `scripts/tool.exe` relative to repo." },
    ]);
    const { proposals, problems } = distilled(answer, [c!], { learnedDir: "/l", key: "abc123def456", existing: [], rows, root: "/B" });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.kind === "create" && proposals[0].content).toContain("scripts/tool.exe");
    expect(problems).toHaveLength(3);
    for (const p of problems) expect(p).toContain("machine-specific");
  });
});
