import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseReflex } from "../../src/core/parse";
import { fmField, setFrontmatterState } from "../../src/loop/frontmatter";
import { learnedDirOf } from "../../src/core";
import { DEFAULT_CONFIG, type Config, type LogRow, type Proposal, type Reflex } from "../../src/types";
import { applyProposal, autoApply, identityDigest, learn, review, verdictRow } from "../../src/loop";

const DAY = 86_400_000;
const NOW = Date.now();

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  tmpDirs.length = 0;
});
/** Temporary project root with a real `.reflex` directory. */
function proj(): string {
  const root = mkdtempSync(join(tmpdir(), "reflex-proj-"));
  mkdirSync(join(root, ".reflex"), { recursive: true });
  tmpDirs.push(root);
  return root;
}

function home(): string {
  const h = mkdtempSync(join(tmpdir(), "reflex-home-"));
  tmpDirs.push(h);
  return h;
}

/** Writes `<root>/.reflex/<name>.md` and returns its path. */
function rule(root: string, name: string, content: string): string {
  const path = join(root, ".reflex", `${name}.md`);
  writeFileSync(path, content);
  return path;
}

/** Parses a rule file from disk so tests act on real hashes, never synthetic ones. */
function parseRule(path: string): Reflex {
  const parsed = parseReflex(readFileSync(path, "utf8"), path, "project");
  if ("message" in parsed) throw new Error(parsed.message);
  return parsed;
}

const firedRow = (hash: string, ts: number, shadow = false, root?: string): Extract<LogRow, { kind: "fired" }> => ({ ts, kind: "fired", reflex: hash, hash, event: "tool", action: "inject", shadow, delivered: !shadow, snippet: "", root });
const overrideRow = (hash: string, ts: number, root?: string): Extract<LogRow, { kind: "override" }> => ({ ts, kind: "override", reflex: hash, hash, root });
/** A correction must recur in a second writer session to be learned (SPEC §10.1, #49). */
const again = (rows: LogRow[]): LogRow[] => [
  ...rows,
  ...rows.map((r) => (r.kind === "prompt" || r.kind === "tool" || r.kind === "result" ? { ...r, session: `${r.session ?? ""}~2` } : r)),
];

const SHADOW_INJECT = "---\non: tool\nmatch: command~^npm\ndo: inject\nstate: shadow\n---\nuse pnpm\n";
const BLOCK_VERSION = "---\non: tool\nmatch: command~^npm\ndo: block\nstate: shadow\n---\nuse pnpm\n";

let seq = 0;
function reflex(o: Partial<Reflex>): Reflex {
  seq++;
  return {
    id: `r${seq}`,
    path: `/nowhere/r${seq}.md`,
    scope: "project",
    on: "tool",
    match: { kind: "regex", regex: /./, source: "." },
    do: "inject",
    state: "active",
    when: [],
    once: "turn",
    body: "b",
    hash: `h${seq}`,
    ...o,
  };
}

let canLink = false;
try {
  const target = mkdtempSync(join(tmpdir(), "reflex-cap-"));
  const link = `${target}-link`;
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  canLink = true;
  rmSync(link);
  rmSync(target, { recursive: true, force: true });
} catch {
  // no privilege to create directory links: link tests skip
}

describe("review — promote", () => {
  test("exactly at promoteAfter → promote; below → not", () => {
    const cfg: Config = { ...DEFAULT_CONFIG, promoteAfter: 3 };
    const at = reflex({ state: "shadow" });
    const below = reflex({ state: "shadow" });
    const rows = [
      firedRow(at.hash, 1, true),
      firedRow(at.hash, 2, true),
      firedRow(at.hash, 3, true), // shadow fires count
      firedRow(below.hash, 1, true),
      firedRow(below.hash, 2, true),
    ];
    const proposals = review({ reflexes: [at, below], rows, config: cfg, now: NOW });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ kind: "promote", path: at.path });
    expect(proposals[0]!.reason).toContain("3x");
    expect(proposals[0]!.reason).toContain("promoteAfter=3");
  });

  test("any override blocks promotion even at threshold", () => {
    const r = reflex({ state: "shadow" });
    const rows = [firedRow(r.hash, 1, true), firedRow(r.hash, 2, true), firedRow(r.hash, 3, true), overrideRow(r.hash, 4)];
    expect(review({ reflexes: [r], rows, config: DEFAULT_CONFIG, now: NOW })).toEqual([]);
  });
});

describe("review — scope and trust", () => {
  test("user/pack reflexes are never judged by one project's log", () => {
    const root = proj();
    const pack = parseRule(rule(root, "pack", "---\non: tool\nmatch: x\ndo: inject\n---\nb\n"));
    pack.scope = "pack";
    const user = parseRule(rule(root, "user", "---\non: tool\nmatch: x\ndo: inject\nstate: shadow\n---\nb\n"));
    user.scope = "user";
    const old = NOW - 90 * DAY;
    utimesSync(pack.path, new Date(old), new Date(old));
    const rows = [firedRow(user.hash, 1, true), firedRow(user.hash, 2, true), firedRow(user.hash, 3, true)];
    const cfg: Config = { ...DEFAULT_CONFIG, maxActive: 0 };
    expect(review({ reflexes: [pack, user], rows, config: cfg, now: NOW })).toEqual([]);
  });

  test("learn bootstraps from an explicit root when the project has no reflexes yet", () => {
    const root = proj();
    const rows: LogRow[] = again([
      { ts: 1, kind: "tool", tool: "bash", command: "python x.py" },
      { ts: 2, kind: "prompt", text: "no, use uv run for python here" },
    ]);
    const proposals = review({ reflexes: [], rows, config: DEFAULT_CONFIG, now: NOW, root, learnedDir: join(root, ".reflex", "learned"), key: "k" });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.path.startsWith(join(root, ".reflex", "learned"))).toBe(true);
  });

  test("without a root review is lifecycle-only: no mining, no creates", () => {
    const root = proj();
    const rows: LogRow[] = [
      { ts: 1, kind: "tool", tool: "bash", command: "python x.py" },
      { ts: 2, kind: "prompt", text: "no, use uv run for python here" },
    ];
    expect(review({ reflexes: [], rows, config: DEFAULT_CONFIG, now: NOW })).toEqual([]);

  });

  test("inject-only autonomy applies maxActive demotes of inject reflexes", () => {
    const root = proj();
    const cfg: Config = { ...DEFAULT_CONFIG, autonomy: "inject-only", maxActive: 1 };
    const keep = parseRule(rule(root, "keep", "---\non: tool\nmatch: x\ndo: inject\n---\nk\n"));
    const drop = parseRule(rule(root, "drop", "---\non: tool\nmatch: x\ndo: inject\n---\nd\n"));
    const rows = [firedRow(keep.hash, NOW - 1), firedRow(keep.hash, NOW - 2)];
    const proposals = review({ reflexes: [keep, drop], rows, config: cfg, now: NOW });
    expect(proposals.map((p) => [p.kind, p.path])).toEqual([["demote", drop.path]]);
    const applied = autoApply(proposals, cfg, root);
    expect(applied).toHaveLength(1);
    expect(applied[0]!.outcome.status).toBe("applied");
    expect(readFileSync(drop.path, "utf8")).toContain("state: shadow");
  });

  test("files the runtime writes are trusted by their new hash when a home is given", () => {
    const root = proj();
    const h = home();
    const cfg: Config = { ...DEFAULT_CONFIG, autonomy: "inject-only" };
    const promote = parseRule(rule(root, "p", "---\non: tool\nmatch: x\ndo: inject\nstate: shadow\n---\np\n"));
    const rows = [firedRow(promote.hash, 1, true), firedRow(promote.hash, 2, true), firedRow(promote.hash, 3, true)];
    const applications = autoApply(review({ reflexes: [promote], rows, config: cfg, now: NOW }), cfg, root, h);
    expect(applications).toHaveLength(1);
    expect(applications[0]!.approved).toBe(true);
    const trust = JSON.parse(readFileSync(join(h, "trust.json"), "utf8")) as { hashes: Record<string, string> };
    expect(trust.hashes[parseRule(promote.path).hash]).toBe("allow");
  });
});

describe("applyProposal — stale-content protection (audit S1/C9)", () => {
  test("a reviewed shadow inject replaced by a block before apply: bytes kept, no trust, not applied", () => {
    const root = proj();
    const h = home();
    const cfg: Config = { ...DEFAULT_CONFIG, autonomy: "inject-only" };
    const path = rule(root, "later-block", SHADOW_INJECT);
    const reviewed = parseRule(path);
    const rows = [1, 2, 3].map((i) => firedRow(reviewed.hash, i, true));
    const proposals = review({ reflexes: [reviewed], rows, config: cfg, now: NOW });
    expect(proposals.map((p) => p.kind)).toEqual(["promote"]);
    // external edit between review and apply: same file, now a block
    writeFileSync(path, BLOCK_VERSION);
    const applications = autoApply(proposals, cfg, root, h);
    expect(applications).toHaveLength(1);
    expect(applications[0]!.outcome).toMatchObject({ status: "skipped" });
    expect(applications[0]!.outcome).toHaveProperty("reason", expect.stringMatching(/stale|changed/i));
    expect(readFileSync(path, "utf8")).toBe(BLOCK_VERSION); // replacement bytes untouched
    expect(applications[0]!.approved).toBe(false);
    const trustFile = join(h, "trust.json");
    expect(() => readFileSync(trustFile, "utf8")).toThrow(); // no trust entry for content we never wrote
  });

  test("a reviewed file edited before deletion survives; a missing target is not a performed mutation", () => {
    const root = proj();
    const path = rule(root, "old", "---\non: tool\nmatch: x\ndo: inject\n---\nb\n");
    utimesSync(path, new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));
    const reviewed = parseRule(path);
    const proposals = review({ reflexes: [reviewed], rows: [], config: DEFAULT_CONFIG, now: NOW });
    expect(proposals.map((p) => p.kind)).toEqual(["delete"]);
    const edited = "---\non: tool\nmatch: x\ndo: inject\n---\nstill relevant now\n";
    writeFileSync(path, edited); // edited after review, before delete
    const outcome = applyProposal(proposals[0]!, { root });
    expect(outcome).toMatchObject({ status: "skipped" });
    expect(readFileSync(path, "utf8")).toBe(edited); // survived

    const missing = applyProposal({ kind: "delete", path: join(root, ".reflex", "gone.md"), reason: "", reflex: { ...reviewed, path: join(root, ".reflex", "gone.md") } }, { root });
    expect(missing).toMatchObject({ status: "skipped" });
  });

  test("create never clobbers an existing destination, trusted or not", () => {
    const root = proj();
    const dest = join(root, ".reflex", "learned", "already-there.md");
    mkdirSync(join(root, ".reflex", "learned"), { recursive: true });
    writeFileSync(dest, "not a reflex, just bytes\n");
    const proposal: Proposal = {
      kind: "create",
      path: dest,
      reason: "",
      content: "---\non: tool\nmatch: command~^npm\ndo: inject\nstate: shadow\n---\nuse pnpm\n",
    };
    expect(applyProposal(proposal, { root })).toMatchObject({ status: "skipped" });
    expect(readFileSync(dest, "utf8")).toBe("not a reflex, just bytes\n");
  });

  test("a write whose trust recording fails is reported applied but not approved", () => {
    const root = proj();
    const h = home();
    mkdirSync(join(h, "trust.json")); // a directory: trust.json cannot be written
    const rows: LogRow[] = again([
      { ts: 1, kind: "tool", tool: "bash", command: "npm i x" },
      { ts: 2, kind: "prompt", text: "no, use pnpm here" },
    ]);
    const applications = autoApply(learn(rows, { root, learnedDir: join(root, ".reflex", "learned"), key: "k", existing: [] }), { ...DEFAULT_CONFIG, learnedWrites: "auto" }, root, h);
    expect(applications).toHaveLength(1);
    expect(applications[0]!.outcome.status).toBe("applied"); // the file landed
    expect(applications[0]!.approved).toBe(false); // but is not trusted
    expect(readFileSync(applications[0]!.outcome.status === "applied" ? applications[0]!.outcome.path : "", "utf8")).toContain("state: shadow");
  });

  test("a held trust.lock is reported with recovery text and is not removed", () => {
    const root = proj();
    const h = home();
    const lock = join(h, "trust.lock");
    const owner = JSON.stringify({ pid: 999999, startedAt: 1710000000000 });
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), owner);
    const rows: LogRow[] = again([
      { ts: 1, kind: "tool", tool: "bash", command: "npm i x" },
      { ts: 2, kind: "prompt", text: "no, use pnpm here" },
    ]);
    const applications = autoApply(learn(rows, { root, learnedDir: join(root, ".reflex", "learned"), key: "k", existing: [] }), { ...DEFAULT_CONFIG, learnedWrites: "auto" }, root, h);
    expect(applications[0]?.approved).toBe(false);
    expect(applications[0]?.trustError ?? "").toContain("pid 999999");
    expect(applications[0]?.trustError ?? "").toContain("docs/SPEC.md");
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe(owner);
    expect(existsSync(join(h, "trust.json"))).toBe(false);
  }, 5000);
});

describe("applyProposal — destination policy (audit S2)", () => {
  test("proposals outside the project rule directories are refused; sentinels unchanged", () => {
    const root = proj();
    const outside = join(root, "outside.md");
    writeFileSync(outside, "---\non: tool\nmatch: x\ndo: inject\nstate: shadow\n---\nb\n");
    const reviewed = parseRule(outside);
    expect(applyProposal({ kind: "promote", path: outside, reason: "", reflex: reviewed }, { root })).toMatchObject({ status: "skipped" });
    expect(readFileSync(outside, "utf8")).toContain("state: shadow");

    const notLearned = join(root, ".reflex", "direct.md");
    expect(
      applyProposal({ kind: "create", path: notLearned, reason: "", content: "---\non: tool\nmatch: x\ndo: inject\nstate: shadow\n---\nb\n" }, { root }),
    ).toMatchObject({ status: "skipped" });
    expect(() => readFileSync(notLearned, "utf8")).toThrow();
  });

  test("a root with no .reflex directory refuses mutations", () => {
    const empty = mkdtempSync(join(tmpdir(), "reflex-empty-"));
    tmpDirs.push(empty);
    expect(
      applyProposal({ kind: "create", path: join(empty, ".reflex", "learned", "x.md"), reason: "", content: "---\non: tool\nmatch: x\ndo: inject\nstate: shadow\n---\nb\n" }, { root: empty }),
    ).toMatchObject({ status: "skipped" });
  });

  test("out-of-repo learned storage under a .reflex home needs no project rule directory", () => {
    const root = home();
    const h = join(home(), ".reflex");
    const learnedDir = learnedDirOf(h, "project-key", root, false);
    const path = join(learnedDir, "manual.md");
    const opts = { root, learnedDir };
    expect(applyProposal({ kind: "create", path, reason: "", content: SHADOW_INJECT }, opts)).toMatchObject({ status: "applied" });
    expect(parseRule(path).state).toBe("shadow");
    expect(applyProposal({ kind: "promote", path, reason: "", reflex: parseRule(path) }, opts)).toMatchObject({ status: "applied" });
    expect(parseRule(path).state).toBe("active");
    expect(applyProposal({ kind: "demote", path, reason: "", reflex: parseRule(path) }, opts)).toMatchObject({ status: "applied" });
    expect(parseRule(path).state).toBe("shadow");

    const autoPath = join(learnedDir, "automatic.md");
    const applied = autoApply(
      [{ kind: "create", path: autoPath, reason: "", content: SHADOW_INJECT }],
      { ...DEFAULT_CONFIG, learnedWrites: "auto" }, root, h, learnedDir,
    );
    expect(applied.map((a) => a.outcome.status)).toEqual(["applied"]);
    expect(parseRule(autoPath).state).toBe("shadow");
    expect(existsSync(join(root, ".reflex"))).toBe(false);
  });

  test.skipIf(!canLink)("a linked .reflex directory is refused; files behind the link are untouched", () => {
    const target = mkdtempSync(join(tmpdir(), "reflex-link-target-"));
    tmpDirs.push(target);
    const sentinel = join(target, "sentinel.md");
    const rulePath = join(target, "r.md");
    writeFileSync(rulePath, SHADOW_INJECT);
    writeFileSync(sentinel, "sentinel bytes\n");
    const reviewed = parseRule(rulePath);
    const root = mkdtempSync(join(tmpdir(), "reflex-link-root-"));
    tmpDirs.push(root);
    symlinkSync(target, join(root, ".reflex"), process.platform === "win32" ? "junction" : "dir");
    expect(applyProposal({ kind: "promote", path: rulePath, reason: "", reflex: reviewed }, { root })).toMatchObject({ status: "skipped" });
    expect(readFileSync(rulePath, "utf8")).toBe(SHADOW_INJECT);
    expect(readFileSync(sentinel, "utf8")).toBe("sentinel bytes\n");
  });

  test.skipIf(!canLink)("a linked .reflex/learned directory refuses creates", () => {
    const target = mkdtempSync(join(tmpdir(), "reflex-link-learn-"));
    tmpDirs.push(target);
    const root = mkdtempSync(join(tmpdir(), "reflex-link-root2-"));
    tmpDirs.push(root);
    mkdirSync(join(root, ".reflex"));
    symlinkSync(target, join(root, ".reflex", "learned"), process.platform === "win32" ? "junction" : "dir");
    expect(
      applyProposal({ kind: "create", path: join(root, ".reflex", "learned", "x.md"), reason: "", content: "---\non: tool\nmatch: x\ndo: inject\nstate: shadow\n---\nb\n" }, { root }),
    ).toMatchObject({ status: "skipped" });
    expect(readdirSync(target)).toEqual([]);
  });

  test("an I/O failure is reported failed, never thrown", () => {
    const root = proj();
    const path = rule(root, "d", "---\non: tool\nmatch: x\ndo: inject\n---\nb\n");
    rmSync(path);
    mkdirSync(path); // a directory where the rule file was: read fails
    const reviewed = parseRule(rule(root, "tmpcopy", "---\non: tool\nmatch: x\ndo: inject\n---\nb\n"));
    const outcome = applyProposal({ kind: "demote", path, reason: "", reflex: { ...reviewed, path } }, { root });
    expect(["skipped", "failed"]).toContain(outcome.status);
    rmSync(path, { recursive: true });
  });
});

describe("review — demote (ask presentations, audit C10)", () => {
  // only PRESENTED asks (delivered=true) are evidence: no-UI auto-refusals and shadow
  // matches fire without anybody being asked
  const askRow = (hash: string, ts: number, delivered: boolean): LogRow => ({
    ts, kind: "fired", reflex: hash, hash, event: "tool", action: "ask", shadow: false, delivered, snippet: "",
  });
  const askRows = (hash: string, presented: number, notPresented: number, overrides: number): LogRow[] => [
    ...Array.from({ length: presented }, (_, i) => askRow(hash, NOW - 1000 + i, true)),
    ...Array.from({ length: notPresented }, (_, i) => askRow(hash, NOW - 2000 + i, false)),
    ...Array.from({ length: overrides }, (_, i) => overrideRow(hash, NOW - i)),
  ];

  test("4 presented asks, 3 overrides (0.75 > 0.5) → demote", () => {
    const r = reflex({ do: "ask" });
    const proposals = review({ reflexes: [r], rows: askRows(r.hash, 4, 0, 3), config: DEFAULT_CONFIG, now: NOW });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ kind: "demote", path: r.path });
    expect(proposals[0]!.reason).toContain("4x");
    expect(proposals[0]!.reason).toContain("3 overrides");
  });

  test("100 non-presented matches dilute nothing: 4/4 presented approvals still demote", () => {
    const r = reflex({ do: "ask" });
    const proposals = review({ reflexes: [r], rows: askRows(r.hash, 4, 100, 4), config: DEFAULT_CONFIG, now: NOW });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ kind: "demote", path: r.path });
    expect(proposals[0]!.reason).toContain("ratio 1.00");
  });

  test("exactly 4 presented but ratio 0.5 (not >) → no demote", () => {
    const r = reflex({ do: "ask" });
    expect(review({ reflexes: [r], rows: askRows(r.hash, 4, 0, 2), config: DEFAULT_CONFIG, now: NOW })).toEqual([]);
  });

  test("ratio above threshold but only 3 presented → no demote (min 4)", () => {
    const r = reflex({ do: "ask" });
    expect(review({ reflexes: [r], rows: askRows(r.hash, 3, 50, 3), config: DEFAULT_CONFIG, now: NOW })).toEqual([]);
  });

  test("inject reflexes are never demoted", () => {
    const r = reflex({ do: "inject" });
    expect(review({ reflexes: [r], rows: askRows(r.hash, 4, 0, 4), config: DEFAULT_CONFIG, now: NOW })).toEqual([]);
  });
});

describe("review — delete", () => {
  test("active, mtime older than pruneAfterDays, zero fires → delete", () => {
    const root = proj();
    const path = rule(root, "dead", "---\non: tool\nmatch: x\ndo: inject\nstate: active\n---\nb\n");
    utimesSync(path, new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));
    const r = parseRule(path);
    const proposals = review({ reflexes: [r], rows: [], config: DEFAULT_CONFIG, now: NOW });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ kind: "delete", path });
    expect(proposals[0]!.reason).toContain("age 40d");
  });

  test("age exactly at pruneAfterDays (not >) → kept", () => {
    const root = proj();
    const path = rule(root, "edge", "---\non: tool\nmatch: x\ndo: inject\nstate: active\n---\nb\n");
    utimesSync(path, new Date(NOW - 30 * DAY), new Date(NOW - 30 * DAY));
    const r = parseRule(path);
    expect(review({ reflexes: [r], rows: [], config: DEFAULT_CONFIG, now: NOW })).toEqual([]);
  });

  test("recent mtime, zero fires → kept", () => {
    const root = proj();
    const path = rule(root, "fresh", "---\non: tool\nmatch: x\ndo: inject\n---\nb\n");
    utimesSync(path, new Date(NOW), new Date(NOW));
    const r = parseRule(path);
    expect(review({ reflexes: [r], rows: [], config: DEFAULT_CONFIG, now: NOW })).toEqual([]);
  });

  test("age from first fired row (file mtime is fresh) → delete", () => {
    const r = reflex({ state: "active" });
    const rows = [firedRow(r.hash, NOW - 40 * DAY)];
    expect(review({ reflexes: [r], rows, config: DEFAULT_CONFIG, now: NOW })).toHaveLength(1);
  });

  test("fire inside the window → kept", () => {
    const r = reflex({ state: "active" });
    const rows = [firedRow(r.hash, NOW - 40 * DAY), firedRow(r.hash, NOW - 1 * DAY)];
    expect(review({ reflexes: [r], rows, config: DEFAULT_CONFIG, now: NOW })).toEqual([]);
  });

  test("shadow reflexes are never delete-proposed", () => {
    const root = proj();
    const path = rule(root, "sh", "---\non: tool\nmatch: x\ndo: inject\nstate: shadow\n---\nb\n");
    utimesSync(path, new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));
    const r = parseRule(path);
    expect(review({ reflexes: [r], rows: [], config: DEFAULT_CONFIG, now: NOW })).toEqual([]);
  });
});

describe("applyProposal — byte-for-byte state edit", () => {
  test("promote rewrites state and epoch, all other CRLF bytes preserved", () => {
    const root = proj();
    const path = rule(root, "crlf", "---\r\non: tool\r\nmatch: command~^npm\r\ndo: block\r\nstate: shadow\r\n---\r\nBody  with  two spaces\r\n");
    const reviewed = parseRule(path);
    const outcome = applyProposal({ kind: "promote", path, reason: "", reflex: reviewed }, { root });
    expect(outcome.status).toBe("applied");
    expect(parseRule(path).lifecycleEpoch).toMatch(/^[a-f0-9-]{36}$/);
    expect(readFileSync(path, "utf8").replace(/^lifecycle: [a-f0-9-]+\r\n/m, "")).toBe(
      "---\r\non: tool\r\nmatch: command~^npm\r\ndo: block\r\nstate: active\r\n---\r\nBody  with  two spaces\r\n",
    );
  });

  test("promote/demote of an authored rule rewrites only the state: and lifecycle: lines", () => {
    const root = proj();
    const token = ["gh", "p_", "0000", "1122", "aabbccdd"].join(""); // runtime-built: never commit a whole secret-shaped literal
    const original = `---\non: result\nmatch: text~invalid token ${token}\ndo: inject\nstate: shadow\n---\nSet API_TOKEN=example-value before retrying.\n`;
    const path = rule(root, "authored", original);
    const authored = (s: string) => s.split("\n").filter((l) => !/^(state|lifecycle):/.test(l));
    expect(applyProposal({ kind: "promote", path, reason: "", reflex: parseRule(path) }, { root })).toMatchObject({ status: "applied" });
    expect(readFileSync(path, "utf8")).toContain(token); // authored matcher literal survives the transition
    expect(readFileSync(path, "utf8")).toContain("API_TOKEN=example-value"); // authored body bytes survive too
    expect(authored(readFileSync(path, "utf8"))).toEqual(authored(original));
    expect(parseRule(path).state).toBe("active");
    expect(applyProposal({ kind: "demote", path, reason: "", reflex: parseRule(path) }, { root })).toMatchObject({ status: "applied" });
    expect(authored(readFileSync(path, "utf8"))).toEqual(authored(original));
    expect(parseRule(path).state).toBe("shadow");
  });

  test("state absent → inserted after do: line", () => {
    const root = proj();
    const path = rule(root, "insert", "---\non: tool\nmatch: x\ndo: inject\n---\nbody\n");
    const reviewed = parseRule(path);
    applyProposal({ kind: "demote", path, reason: "", reflex: reviewed }, { root });
    expect(parseRule(path).lifecycleEpoch).toMatch(/^[a-f0-9-]{36}$/);
    expect(readFileSync(path, "utf8").replace(/^lifecycle: [a-f0-9-]+\n/m, "")).toBe("---\non: tool\nmatch: x\ndo: inject\nstate: shadow\n---\nbody\n");
  });

  test("setFrontmatterState with no do: line inserts before the closing fence", () => {
    // such a file is not a valid reflex (missing do), so applyProposal can never see it;
    // the frontmatter helper still keeps its byte-preserving insertion contract
    expect(setFrontmatterState("---\non: stop\nmatch: y\n---\nbody\n", "shadow")).toBe(
      "---\non: stop\nmatch: y\nstate: shadow\n---\nbody\n",
    );
  });

  test("create writes content under .reflex/learned; delete removes the file", () => {
    const root = proj();
    const content = "---\non: tool\nmatch: x\ndo: inject\nstate: shadow\n---\nx\n";
    const p: Proposal = { kind: "create", path: join(root, ".reflex", "learned", "a-b-c-123456.md"), reason: "", content };
    const outcome = applyProposal(p, { root });
    expect(outcome.status).toBe("applied");
    if (outcome.status !== "applied") return;
    expect(outcome.hash).toBeTypeOf("string");
    expect(readFileSync(outcome.path, "utf8")).toBe(content);
    const written = parseRule(outcome.path);
    expect(applyProposal({ kind: "delete", path: outcome.path, reason: "", reflex: written }, { root })).toMatchObject({ status: "applied" });
  });

  test("promote on a missing file is skipped, not a throw and not a mutation", () => {
    const root = proj();
    const missing = join(root, ".reflex", "nope-xyz.md");
    const outcome = applyProposal({ kind: "promote", path: missing, reason: "", reflex: reflex({ path: missing }) }, { root });
    expect(outcome).toMatchObject({ status: "skipped" });
    expect(applyProposal({ kind: "delete", path: missing, reason: "", reflex: reflex({ path: missing }) }, { root })).toMatchObject({ status: "skipped" });
  });

  test("promoting an already-active file is skipped as a no-transition", () => {
    const root = proj();
    const path = rule(root, "already", "---\non: tool\nmatch: x\ndo: inject\nstate: active\n---\nb\n");
    const reviewed = parseRule(path);
    expect(applyProposal({ kind: "promote", path, reason: "", reflex: reviewed }, { root })).toMatchObject({ status: "skipped" });
  });
});

describe("review — maxActive projected capacity (audit C5/D4)", () => {
  const shadowRule = (root: string, name: string): Reflex => parseRule(rule(root, name, `---\non: tool\nmatch: command~^${name}\ndo: inject\nstate: shadow\n---\nb\n`));
  const activeRule = (root: string, name: string): Reflex => parseRule(rule(root, name, `---\non: tool\nmatch: command~^${name}\ndo: inject\n---\nb\n`));
  const fires = (r: Reflex, n: number, shadow = true): LogRow[] => Array.from({ length: n }, (_, i) => firedRow(r.hash, NOW - n + i, shadow));

  test("at cap, an eligible promotion is deferred, not churned in over an incumbent", () => {
    const root = proj();
    const incumbent = activeRule(root, "incumbent");
    const eligible = shadowRule(root, "newcomer");
    const proposals = review({ reflexes: [incumbent, eligible], rows: [...fires(incumbent, 1, false), ...fires(eligible, 3)], config: { ...DEFAULT_CONFIG, maxActive: 1 }, now: NOW });
    expect(proposals).toEqual([]); // promotion deferred; the incumbent is preserved
  });

  test("a scheduled deletion frees a real slot: three actives at cap two admit the promotion", () => {
    const root = proj();
    const dead = activeRule(root, "dead");
    utimesSync(dead.path, new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));
    const keep = activeRule(root, "keep");
    const spare = activeRule(root, "spare");
    const eligible = shadowRule(root, "newcomer");
    const proposals = review({
      reflexes: [dead, keep, spare, eligible],
      rows: [...fires(keep, 9, false), ...fires(spare, 5, false), ...fires(eligible, 3)],
      config: { ...DEFAULT_CONFIG, maxActive: 2 },
      now: NOW,
    });
    const kinds = proposals.map((p) => [p.kind, p.kind === "create" ? basename(p.path) : p.reflex.id]);
    // delete + over-cap demote (spare, fewer fires) free two slots; the promotion fills one
    expect(kinds).toEqual([["delete", "dead"], ["promote", "newcomer"], ["demote", "spare"]]);
  });

  test("multiple simultaneous promotions admit only to capacity", () => {
    const root = proj();
    const a = shadowRule(root, "a");
    const b = shadowRule(root, "b");
    const c = shadowRule(root, "c");
    const rows = [a, b, c].flatMap((r) => fires(r, 3));
    const proposals = review({ reflexes: [a, b, c], rows, config: { ...DEFAULT_CONFIG, maxActive: 2 }, now: NOW });
    expect(proposals.filter((p) => p.kind === "promote")).toHaveLength(2); // third deferred
  });

  test("maxActive zero defers every promotion", () => {
    const root = proj();
    const eligible = shadowRule(root, "newcomer");
    const proposals = review({ reflexes: [eligible], rows: fires(eligible, 3), config: { ...DEFAULT_CONFIG, maxActive: 0 }, now: NOW });
    expect(proposals).toEqual([]);
  });

  test("already-over-cap manual-only guards stay as pending demotes, never silently dropped", () => {
    const root = proj();
    const g1 = parseRule(rule(root, "g1", "---\non: tool\nmatch: x\ndo: ask\n---\nb\n"));
    const g2 = parseRule(rule(root, "g2", "---\non: tool\nmatch: x\ndo: ask\n---\nb\n"));
    const g3 = parseRule(rule(root, "g3", "---\non: tool\nmatch: x\ndo: ask\n---\nb\n"));
    const proposals = review({ reflexes: [g1, g2, g3], rows: [], config: { ...DEFAULT_CONFIG, maxActive: 2 }, now: NOW });
    expect(proposals).toHaveLength(1); // one excess demote proposed, awaiting the user
    expect(proposals[0]).toMatchObject({ kind: "demote" });
  });
});

describe("autoApply", () => {
  const shadowFile = (root: string, name: string, action: string, state = "shadow"): { path: string; reflex: Reflex } => {
    const path = rule(root, name, `---\non: tool\nmatch: command~^${name}\ndo: ${action}\nstate: ${state}\n---\nb\n`);
    return { path, reflex: parseRule(path) };
  };
  const askRows = (hash: string, presented: number, overrides: number): LogRow[] => [
    ...Array.from({ length: presented }, (_, i) => ({ ts: NOW - presented + i, kind: "fired" as const, reflex: hash, hash, event: "tool" as const, action: "ask" as const, shadow: false, delivered: true, snippet: "" })),
    ...Array.from({ length: overrides }, (_, i) => overrideRow(hash, NOW - i)),
  ];

  test('autonomy "review" applies nothing', () => {
    const root = proj();
    const { path, reflex: r } = shadowFile(root, "inj", "inject");
    const proposals = review({ reflexes: [r], rows: [1, 2, 3].map((i) => firedRow(r.hash, NOW - i, true)), config: DEFAULT_CONFIG, now: NOW });
    expect(autoApply(proposals, { ...DEFAULT_CONFIG, autonomy: "review" }, root)).toEqual([]);
    expect(readFileSync(path, "utf8")).toContain("state: shadow");
  });

  test('autonomy "inject-only" promotes inject but not ask; ask demote never applied', () => {
    const root = proj();
    const inj = shadowFile(root, "inj", "inject");
    const blk = shadowFile(root, "blk", "ask");
    const demoteTarget = shadowFile(root, "dem", "ask", "active");
    const rows: LogRow[] = [
      ...[1, 2, 3].map((i) => firedRow(inj.reflex.hash, NOW - i, true)),
      ...[1, 2, 3].map((i) => firedRow(blk.reflex.hash, NOW - i, true)),
      ...askRows(demoteTarget.reflex.hash, 4, 3),
    ];
    const cfg: Config = { ...DEFAULT_CONFIG, autonomy: "inject-only" };
    const proposals = review({ reflexes: [inj.reflex, blk.reflex, demoteTarget.reflex], rows, config: cfg, now: NOW });
    const applications = autoApply(proposals, cfg, root);
    expect(applications.filter((a) => a.outcome.status === "applied").map((a) => a.proposal.kind)).toEqual(["promote"]);
    expect(readFileSync(inj.path, "utf8")).toContain("state: active");
    expect(readFileSync(blk.path, "utf8")).toContain("state: shadow");
    expect(readFileSync(demoteTarget.path, "utf8")).toContain("state: active");
  });

  test("a promotion whose freeing demote was autonomy-blocked does not overflow the cap (audit C5)", () => {
    const root = proj();
    const guard = shadowFile(root, "guard", "ask", "active"); // overridden often -> demote proposed
    const eligible = shadowFile(root, "newcomer", "inject");
    const rows: LogRow[] = [...askRows(guard.reflex.hash, 4, 4), ...[1, 2, 3].map((i) => firedRow(eligible.reflex.hash, NOW - i, true))];
    const cfg: Config = { ...DEFAULT_CONFIG, autonomy: "inject-only", maxActive: 1 };
    const proposals = review({ reflexes: [guard.reflex, eligible.reflex], rows, config: cfg, now: NOW });
    // review projected: demote(guard) frees the slot the promote fills
    const applications = autoApply(proposals, cfg, root, undefined, undefined, { maxActive: 1, activeCount: 1 });
    const applied = applications.filter((a) => a.outcome.status === "applied");
    expect(applied.map((a) => a.proposal.kind)).toEqual([]); // ask demote filtered by autonomy -> no freed slot -> promotion declined
    expect(readFileSync(eligible.path, "utf8")).toContain("state: shadow");
    expect(readFileSync(guard.path, "utf8")).toContain("state: active");
    expect(applications.some((a) => a.proposal.kind === "promote" && a.outcome.status === "skipped")).toBe(true);
  });

  test('autonomy "inject-only" applies inject creates', () => {
    const root = proj();
    const rows: LogRow[] = again([
      { ts: 1, kind: "tool", tool: "Bash", command: "npm i -D x" },
      { ts: 2, kind: "prompt", text: "no, use pnpm here" },
    ]);
    const proposals = learn(rows, { root, learnedDir: join(root, ".reflex", "learned"), key: "k", existing: [] });
    const applications = autoApply(proposals, { ...DEFAULT_CONFIG, autonomy: "inject-only", learnedWrites: "auto" }, root);
    expect(applications).toHaveLength(1);
    const outcome = applications[0]!.outcome;
    expect(outcome.status).toBe("applied");
    if (outcome.status !== "applied") return;
    expect(readFileSync(outcome.path, "utf8")).toContain("state: shadow");
  });

  test('autonomy "auto" applies the ask demote', () => {
    const root = proj();
    const { path, reflex: r } = shadowFile(root, "dem", "ask", "active");
    const cfg: Config = { ...DEFAULT_CONFIG, autonomy: "auto" };
    const proposals = review({ reflexes: [r], rows: askRows(r.hash, 4, 3), config: cfg, now: NOW });
    const applications = autoApply(proposals, cfg, root);
    expect(applications.filter((a) => a.outcome.status === "applied").map((a) => a.proposal.kind)).toEqual(["demote"]);
    expect(readFileSync(path, "utf8")).toContain("state: shadow");
  });
});

describe("learned storage — issue #1 acceptance", () => {
  const KEY = "abc123def456";
  const S = "sess-1";
  const tb = (exc: string): string =>
    `Traceback (most recent call last):\n  File "/repo/src/y.py", line 3, in <module>\n    run()\n${exc}`;
  const tbErr = (exc: string, ts: number, call: string): LogRow => ({ ts, kind: "result", tool: "Bash", error: true, text: tb(exc), call, session: S });
  const cmd = (call: string, command: string, ts: number): LogRow => ({ ts, kind: "tool", tool: "Bash", command, call, session: S });
  const ok = (call: string, ts: number): LogRow => ({ ts, kind: "result", tool: "Bash", error: false, text: "ok", call, session: S });

  /** Admission (SPEC §10.1) needs cross-session evidence: the same episode replayed by a second writer session. */
  const twice = (rows: LogRow[]): LogRow[] => [
    ...rows,
    ...rows.map((r) => ("session" in r && r.session !== undefined ? { ...r, session: `${r.session}~2` } : r)),
  ];
  const ORCH_SEND =
    "env -u PYTHONPATH /usr/local/bin/orca orchestration send --from term_fb331866-5009 --thread thr_deadbeef00000000 --task-id task_fc9a102b3c53";

  test("a downstream lane shape learns nothing: distinct exceptions, session-bound success", () => {
    const repo = mkdtempSync(join(tmpdir(), "reflex-repo-"));
    const home = mkdtempSync(join(tmpdir(), "reflex-home-"));
    tmpDirs.push(repo, home);
    const rows: LogRow[] = [
      cmd("c1", "uv run y.py", 1),
      tbErr("ValueError: cannot reorder 3 items", 2, "c1"),
      cmd("c2", "uv run y.py", 3),
      tbErr("ModuleNotFoundError: No module named 'requests'", 4, "c2"),
      cmd("c3", ORCH_SEND, 5),
      { ts: 6, kind: "result", tool: "Bash", error: false, text: "sent", call: "c3", session: S },
    ];
    const proposals = review({
      reflexes: [],
      rows,
      config: DEFAULT_CONFIG,
      now: NOW,
      root: repo,
      learnedDir: learnedDirOf(home, KEY, repo, false),
      key: KEY,
    });
    expect(proposals).toEqual([]);
    autoApply(proposals, DEFAULT_CONFIG, repo, home);
    expect(existsSync(join(repo, ".reflex"))).toBe(false);
    expect(existsSync(join(home, "learned"))).toBe(false);
  });

  test("creates land under <home>/learned/<key>, never in the repo; footer kept on disk", () => {
    const repo = mkdtempSync(join(tmpdir(), "reflex-repo-"));
    const home = mkdtempSync(join(tmpdir(), "reflex-home-"));
    tmpDirs.push(repo, home);
    const rows: LogRow[] = twice([
      cmd("c1", "uv run y.py", 1),
      tbErr("ValueError: cannot reorder 3 items", 2, "c1"),
      cmd("c2", "uv run y.py", 3),
      tbErr("ValueError: cannot reorder 9 items", 4, "c2"),
      cmd("c3", "uv add requests", 5),
      ok("c3", 6),
    ]);
    const dir = learnedDirOf(home, KEY, repo, false);
    const proposals = review({ reflexes: [], rows, config: DEFAULT_CONFIG, now: NOW, root: repo, learnedDir: dir, key: KEY });
    expect(proposals).toHaveLength(2); // the admitted remedy plus its shape's prevention hint
    // publication consent gates the write: default "review" never creates learned files
    expect(autoApply(proposals, DEFAULT_CONFIG, repo, home, dir)).toEqual([]);
    const applied = autoApply(proposals, { ...DEFAULT_CONFIG, learnedWrites: "auto" }, repo, home, dir);
    expect(applied).toHaveLength(2);
    const first = applied[0]!;
    if (first.outcome.status !== "applied") throw new Error(`expected applied, got ${first.outcome.status}`);
    expect(first.outcome.path!.startsWith(realpathSync(dir))).toBe(true);
    expect(existsSync(join(repo, ".reflex"))).toBe(false); // the worktree stays clean
    const written = readFileSync(first.outcome.path!, "utf8");
    expect(written).toContain(`· project=${KEY} · tool=Bash · sig=valueerror: cannot reorder # items -->`);
  });

  test("learnedInRepo: true restores in-repo learned storage", () => {
    const repo = mkdtempSync(join(tmpdir(), "reflex-repo-"));
    const home = mkdtempSync(join(tmpdir(), "reflex-home-"));
    tmpDirs.push(repo, home);
    expect(learnedDirOf(home, KEY, repo, true)).toBe(join(repo, ".reflex", "learned"));
    const rows: LogRow[] = again([
      { ts: 1, kind: "tool", tool: "bash", command: "python x.py", call: "c1", session: S },
      { ts: 2, kind: "prompt", text: "no, use uv run for python here", session: S },
    ]);
    const proposals = review({
      reflexes: [],
      rows,
      config: { ...DEFAULT_CONFIG, learnedInRepo: true },
      now: NOW,
      root: repo,
      learnedDir: learnedDirOf(home, KEY, repo, true),
      key: KEY,
    });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.path.startsWith(join(repo, ".reflex", "learned"))).toBe(true);
  });
});

describe("review — worktree lifecycle isolation", () => {
  test("foreign and unattributed fires cannot promote a local shadow", () => {
    const root = proj();
    const sibling = proj();
    const r = parseRule(rule(root, "same", SHADOW_INJECT));
    const rows = [
      firedRow(r.hash, NOW, true, root),
      ...Array.from({ length: 3 }, () => firedRow(r.hash, NOW, true, sibling)),
      ...Array.from({ length: 3 }, () => firedRow(r.hash, NOW, true)),
    ];
    expect(review({ reflexes: [r], rows, config: DEFAULT_CONFIG, root, now: NOW })).toEqual([]);
    const equivalent = `${(process.platform === "win32" ? root.toUpperCase() : root).replace(/\\/g, "/")}/`;
    rows.push(firedRow(r.hash, NOW, true, equivalent), firedRow(r.hash, NOW, true, root));
    expect(review({ reflexes: [r], rows, config: DEFAULT_CONFIG, root, now: NOW })).toEqual([
      expect.objectContaining({ kind: "promote", path: r.path }),
    ]);
  });

  test("foreign overrides cannot disqualify local promotion", () => {
    const root = proj();
    const r = parseRule(rule(root, "same", SHADOW_INJECT));
    const rows: LogRow[] = [
      ...Array.from({ length: 3 }, () => firedRow(r.hash, NOW, true, root)),
      overrideRow(r.hash, NOW, proj()),
      overrideRow(r.hash, NOW),
    ];
    expect(review({ reflexes: [r], rows, config: DEFAULT_CONFIG, root, now: NOW })).toEqual([
      expect.objectContaining({ kind: "promote", path: r.path }),
    ]);
    rows.push(overrideRow(r.hash, NOW, root));
    expect(review({ reflexes: [r], rows, config: DEFAULT_CONFIG, root, now: NOW })).toEqual([]);
  });

  test("ask demotion counts only local presentations and overrides", () => {
    const root = proj();
    const sibling = proj();
    const r = parseRule(rule(root, "ask", "---\non: tool\nmatch: x\ndo: ask\n---\nConfirm.\n"));
    const presented = (where: string): LogRow => ({ ...firedRow(r.hash, NOW, false, where), action: "ask" });
    const local = Array.from({ length: 4 }, () => presented(root));
    const foreignOverrides = Array.from({ length: 4 }, () => overrideRow(r.hash, NOW, sibling));
    expect(review({
      reflexes: [r], rows: [...local, overrideRow(r.hash, NOW, root), ...foreignOverrides],
      config: DEFAULT_CONFIG, root, now: NOW,
    })).toEqual([]);
    expect(review({
      reflexes: [r],
      rows: [...local, ...Array.from({ length: 3 }, () => overrideRow(r.hash, NOW, root)), ...Array.from({ length: 10 }, () => presented(sibling))],
      config: DEFAULT_CONFIG, root, now: NOW,
    })).toEqual([expect.objectContaining({ kind: "demote", path: r.path })]);
  });

  test("foreign activity does not keep an idle local rule alive", () => {
    const root = proj();
    const r = parseRule(rule(root, "old", "---\non: tool\nmatch: x\ndo: inject\n---\nHint.\n"));
    const old = new Date(NOW - 40 * DAY);
    utimesSync(r.path, old, old);
    const rows = [firedRow(r.hash, NOW, false, proj())];
    expect(review({ reflexes: [r], rows, config: DEFAULT_CONFIG, root, now: NOW })).toEqual([
      expect.objectContaining({ kind: "delete", path: r.path }),
    ]);
    rows.push(firedRow(r.hash, NOW, false, root));
    expect(review({ reflexes: [r], rows, config: DEFAULT_CONFIG, root, now: NOW })).toEqual([]);
  });

  test("foreign popularity cannot protect a local rule from the active cap", () => {
    const root = proj();
    const sibling = proj();
    const a = parseRule(rule(root, "a", "---\non: tool\nmatch: a\ndo: inject\n---\nA.\n"));
    const b = parseRule(rule(root, "b", "---\non: tool\nmatch: b\ndo: inject\n---\nB.\n"));
    const rows = [
      ...Array.from({ length: 3 }, () => firedRow(a.hash, NOW, false, root)),
      firedRow(b.hash, NOW, false, root),
      ...Array.from({ length: 10 }, () => firedRow(b.hash, NOW, false, sibling)),
    ];
    expect(review({ reflexes: [a, b], rows, config: { ...DEFAULT_CONFIG, maxActive: 1 }, root, now: NOW })).toEqual([
      expect.objectContaining({ kind: "demote", path: b.path }),
    ]);
  });
});

describe("review — learned-storage evidence ownership", () => {
  test.each([false, true])("learnedInRepo=%s preserves the storage's evidence boundary", (learnedInRepo) => {
    const root = proj();
    const sibling = proj();
    const store = home();
    const learnedDir = learnedDirOf(store, "shared-key", root, learnedInRepo);
    mkdirSync(learnedDir, { recursive: true });
    const path = join(learnedDir, "remedy.md");
    const active = "---\non: tool\nmatch: x\ndo: inject\nonce: session\nstate: active\n---\nRemedy.\n";
    writeFileSync(path, active);
    let r = parseRule(path);
    const old = new Date(NOW - 40 * DAY);
    utimesSync(path, old, old);
    const config = { ...DEFAULT_CONFIG, learnedInRepo };
    const proposals = review({
      reflexes: [r], rows: [firedRow(r.hash, NOW, false, sibling)], config, root, learnedDir, now: NOW,
    });
    autoApply(proposals, config, root, store, learnedDir);
    expect(existsSync(path)).toBe(!learnedInRepo); // only the local idle copy may be deleted

    const shadow = active.replace("state: active", "state: shadow");
    writeFileSync(path, shadow);
    r = parseRule(path);
    const local = parseRule(rule(root, "copy", shadow)); // identical hash, separate local file
    expect(review({
      reflexes: [r, local],
      rows: Array.from({ length: 3 }, () => firedRow(r.hash, NOW, true, sibling)),
      config, root, learnedDir, now: NOW,
    })).toEqual(learnedInRepo ? [] : [expect.objectContaining({ kind: "promote", path })]);
  });
});

describe("review — #59 start-up hint staleness", () => {
  const KEY = "beef59cafe";
  const LANE = "0f1e2d3c4b5a6978";
  const FAIL = "Error: database schema out of date";

  /** One rooted writer session: `uv run pytest` fails the same way twice, `uv sync` repairs it, the retry passes. */
  const episode = (s: string, base: number, root: string): LogRow[] => [
    { ts: base, kind: "tool", tool: "bash", command: "uv run pytest", call: `${s}-1`, session: s, root },
    { ts: base + 1, kind: "result", tool: "bash", error: true, text: FAIL, call: `${s}-1`, session: s, root },
    { ts: base + 2, kind: "tool", tool: "bash", command: "uv run pytest", call: `${s}-2`, session: s, root },
    { ts: base + 3, kind: "result", tool: "bash", error: true, text: FAIL, call: `${s}-2`, session: s, root },
    { ts: base + 4, kind: "tool", tool: "bash", command: "uv sync", call: `${s}-3`, session: s, root },
    { ts: base + 5, kind: "result", tool: "bash", error: false, text: "Installed", call: `${s}-3`, session: s, root },
    { ts: base + 6, kind: "tool", tool: "bash", command: "uv run pytest", call: `${s}-4`, session: s, root },
    { ts: base + 7, kind: "result", tool: "bash", error: false, text: "2 passed", call: `${s}-4`, session: s, root },
  ];

  test("a start-up hint the failure outgrew is deleted by its holdout verdict and never re-mined", () => {
    const repo = mkdtempSync(join(tmpdir(), "reflex-proj-"));
    const home = mkdtempSync(join(tmpdir(), "reflex-home-"));
    tmpDirs.push(repo, home);
    mkdirSync(join(repo, ".reflex"), { recursive: true });
    const learnedDir = learnedDirOf(home, KEY, repo, false);
    const cfg: Config = { ...DEFAULT_CONFIG, learnedWrites: "auto" };
    const evidence = [...episode("w1", 1, repo), ...episode("w2", 101, repo)];
    const run = (rows: LogRow[]): Proposal[] =>
      review({ reflexes: learnedFiles().map(parseRule), rows, config: cfg, now: NOW, root: repo, learnedDir, key: KEY, lane: LANE });
    const learnedFiles = (): string[] =>
      (existsSync(learnedDir) ? readdirSync(learnedDir) : []).map((f) => join(learnedDir, f));

    // 1. the miner writes a real start-up hint: shadow, lane-stamped, delivered nowhere yet
    const minted = run(evidence);
    expect(minted.some((p) => p.kind === "create" && p.content.includes("Known start-up failure"))).toBe(true);
    autoApply(minted, cfg, repo, home, learnedDir);
    const hintPath = learnedFiles().find((p) => readFileSync(p, "utf8").includes("Known start-up failure"));
    if (hintPath === undefined) throw new Error("start-up hint file was not written");
    const hint = parseRule(hintPath);
    expect(hint).toMatchObject({ on: "prompt", state: "shadow", learnedLane: LANE });
    expect(hint.body).toContain("Run first: `uv sync`");

    // 2. shadow fires never deliver; three distinct sessions earn promotion
    const fire = (hash: string, session: string, arm: "shadow" | "treated" | "holdout", ts: number): LogRow => ({
      ts, kind: "fired", reflex: hint.id, hash, event: "prompt", action: "inject",
      shadow: arm !== "treated", delivered: arm === "treated", ...(arm === "holdout" ? { holdout: true } : {}),
      snippet: "", session, root: repo,
    });
    const shadowEra = ["p1", "p2", "p3"].map((s, i) => fire(hint.hash, s, "shadow", NOW + i));
    const [promote] = run([...evidence, ...shadowEra]).filter((p) => p.path === hintPath);
    expect(promote).toMatchObject({ kind: "promote" });
    expect(applyProposal(promote!, { root: repo, learnedDir }).status).toBe("applied");
    const active = parseRule(hintPath);
    expect(active.state).toBe("active");

    // 3. the failure stopped recurring: every later session is clean, yet the hint still fires
    //    at each first prompt (delivered or held out) — idleness pruning can never retire it
    const treated = Array.from({ length: 5 }, (_, i) => fire(active.hash, `t${i}`, "treated", NOW + 10 + i));
    const control = Array.from({ length: 5 }, (_, i) => fire(active.hash, `h${i}`, "holdout", NOW + 20 + i));
    const judgedRows = [...evidence, ...shadowEra, ...treated, ...control];
    const [verdict] = run(judgedRows).filter((p) => p.path === hintPath);
    expect(verdict).toMatchObject({ kind: "delete", verdict: true });
    const outcome = applyProposal(verdict!, { root: repo, learnedDir });
    expect(outcome.status).toBe("applied");
    expect(existsSync(hintPath)).toBe(false);

    // 4. the applied tombstone outlives the file: re-mining the original evidence resurrects nothing
    const tomb = verdictRow(verdict!, outcome, { session: "t4", root: repo });
    if (!tomb || tomb.kind !== "verdict") throw new Error("applied verdict did not leave a tombstone");
    expect(tomb.identity).toBe(identityDigest(active));
    expect(run([...judgedRows, tomb]).filter((p) => p.kind === "create")).toEqual([]);
    expect(existsSync(hintPath)).toBe(false);
  });
});

describe("maxActive capacity basis (full-remediation A5)", () => {
  const body = (name: string, state: string, extra = "") => `---\non: tool\nmatch: command~^${name}\ndo: inject\nstate: ${state}\n${extra}---\nb\n`;
  const fires = (r: Reflex, n: number): LogRow[] => Array.from({ length: n }, (_, i) => firedRow(r.hash, NOW - n + i, true));

  test("review counts inert lane-less learned actives against the cap it plans promotions into", () => {
    const root = proj();
    const legacy = { ...parseRule(rule(root, "legacy", body("legacy", "active"))), learned: true, learnedLane: undefined };
    const eligible = parseRule(rule(root, "newcomer", body("newcomer", "shadow")));
    const proposals = review({ reflexes: [legacy, eligible], rows: fires(eligible, 3), config: { ...DEFAULT_CONFIG, maxActive: 1 }, now: NOW });
    expect(proposals.filter((p) => p.kind === "promote")).toEqual([]); // the legacy file is still an active slot at delivery time
  });

  test("autoApply never admits a promotion into a fractional slot (maxActive 2.5, two active)", () => {
    const root = proj();
    const path = rule(root, "newcomer", body("newcomer", "shadow"));
    const r = parseRule(path);
    const out = autoApply([{ kind: "promote", path, reason: "", reflex: r }], { ...DEFAULT_CONFIG, autonomy: "auto" }, root, undefined, undefined, { maxActive: 2.5, activeCount: 2 });
    expect(out.filter((a) => a.outcome.status === "applied")).toEqual([]);
    expect(readFileSync(path, "utf8")).toContain("state: shadow");
  });

  test("autoApply with a negative maxActive admits nothing", () => {
    const root = proj();
    const path = rule(root, "newcomer", body("newcomer", "shadow"));
    const r = parseRule(path);
    const out = autoApply([{ kind: "promote", path, reason: "", reflex: r }], { ...DEFAULT_CONFIG, autonomy: "auto" }, root, undefined, undefined, { maxActive: -1, activeCount: 0 });
    expect(out.filter((a) => a.outcome.status === "applied")).toEqual([]);
  });

  test("review with a fractional maxActive plans promotions only into whole slots", () => {
    const root = proj();
    const active = [0, 1].map((i) => parseRule(rule(root, `act${i}`, body(`act${i}`, "active"))));
    const eligible = parseRule(rule(root, "newcomer", body("newcomer", "shadow")));
    const rows = [...active.flatMap((r) => fires(r, 1)), ...fires(eligible, 3)];
    const proposals = review({ reflexes: [...active, eligible], rows, config: { ...DEFAULT_CONFIG, maxActive: 2.5 }, now: NOW });
    expect(proposals.filter((p) => p.kind === "promote")).toEqual([]);
  });


  test("five actives at cap four with one planned delete: the delete alone restores the cap, no extra incumbent is demoted", () => {
    const root = proj();
    const dead = parseRule(rule(root, "dead", body("dead", "active")));
    utimesSync(dead.path, new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));
    const keep = [0, 1, 2, 3].map((i) => parseRule(rule(root, `keep${i}`, body(`keep${i}`, "active"))));
    const rows = keep.flatMap((r) => Array.from({ length: 3 }, (_, i) => firedRow(r.hash, NOW - 3 + i, false)));
    const proposals = review({ reflexes: [dead, ...keep], rows, config: { ...DEFAULT_CONFIG, maxActive: 4 }, now: NOW });
    expect(proposals.map((p) => [p.kind, p.kind === "create" ? "" : p.reflex.id])).toEqual([["delete", "dead"]]);
  });
});

test("cheaper harmful hints retain the recovery harm verdict", () => {
 const root = proj();
 const learnedDir = join(root, ".reflex", "learned");
 const r = reflex({ path: join(learnedDir, "harmful.md"), on: "result", once: "session",
  match: { kind: "regex", field: "text", source: "missing dep", regex: /missing dep/i },
  body: "Last time this error was fixed by: npm install dep" });
 const rows: LogRow[] = [];
 const priced: LogRow[] = [];
 for (const treated of [true, false]) for (let i = 0; i < 5; i++) {
  const session = `${treated ? "t" : "c"}${i}`;
  const episode: LogRow[] = [
   { ts: 1, kind: "tool", tool: "bash", command: "npm test", call: "a", session, root },
   { ts: 2, kind: "result", tool: "bash", text: "Error: missing dep", error: true, call: "a", session, root },
   { ts: 3, kind: "fired", reflex: r.id, hash: r.hash, event: "result", action: "inject", shadow: !treated,
    delivered: treated, ...(treated ? {} : { holdout: true }), snippet: r.body, call: "a", session, root },
   { ts: 4, kind: "tool", tool: "bash", command: "npm test", call: "b", session, root },
   { ts: 5, kind: "result", tool: "bash", text: treated ? "Error: missing dep" : "ok", error: treated, call: "b", session, root },
   { ts: 6, kind: "end", session, root },
  ];
  rows.push(...episode);
  priced.push(...episode.slice(0, -1), { ts: 6, kind: "end", session, root, ...{ cost_usd: treated ? 0.01 : 1 } });
 }
 const run = (log: LogRow[]) => review({ reflexes: [r], rows: log, config: DEFAULT_CONFIG, now: NOW, root, learnedDir }).filter((p) => p.path === r.path);
 expect(run(rows)).toMatchObject([{ kind: "delete", verdict: true }]);
 expect(run(priced)).toEqual(run(rows));
});

describe("frontmatter helpers — whitespace-padded keys and CRLF/BOM", () => {
  test("fmField and setFrontmatterState handle whitespace-padded keys without duplicating state:", () => {
    const padded = "\uFEFF---\r\non : tool\r\nmatch: cmd \"rm\"\r\ndo : inject\r\n  state : shadow\r\n---\r\nBody.\r\n";
    expect(fmField(padded, "state")).toBe("shadow");
    expect(fmField(padded, "do")).toBe("inject");

    const updated = setFrontmatterState(padded, "active");
    expect(updated.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(updated).toContain("\r\nstate: active\r\n");
    const stateLines = updated.split("\n").filter((l) => /^\s*state\s*:/.test(l));
    expect(stateLines).toHaveLength(1);
    const parsed = parseReflex(updated, "/tmp/padded.md", "project");
    expect("message" in parsed).toBe(false);
    if (!("message" in parsed)) {
      expect(parsed.state).toBe("active");
    }

    const noStateWithDo = "---\r\non: tool\r\nmatch: x\r\n  do : inject\r\n---\r\nBody.\r\n";
    const insertedAfterDo = setFrontmatterState(noStateWithDo, "shadow");
    expect(insertedAfterDo).toBe("---\r\non: tool\r\nmatch: x\r\n  do : inject\r\nstate: shadow\r\n---\r\nBody.\r\n");

    const noStateWithStart = "---\nflow: 1\n  start : prompt hi\n---\n";
    expect(setFrontmatterState(noStateWithStart, "shadow")).toBe(
      "---\nflow: 1\n  start : prompt hi\nstate: shadow\n---\n",
    );
  });
});
