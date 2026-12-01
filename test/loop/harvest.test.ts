import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReflex } from "../../src/core/parse";
import { normalizeRoot } from "../../src/core/project";
import { learn } from "../../src/loop";
import { clusters, type Cluster } from "../../src/loop/distill";
import { gitRemoteFailure, loadOmpHistory, ompSessionRows, redactRemote } from "../../src/loop/harvest";
import type { LogRow } from "../../src/types";

// #179: these tests drive real git spawns (remoteOf inside loadOmpHistory); bun's 5 s file default
// killed an in-flight git at a framework deadline once — 30 s is this file's I/O hang guard.
setDefaultTimeout(30_000);

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  tmpDirs.length = 0;
});

const at = "2026-10-18T00:00:00.000Z";
/** one OMP session file: header, a prompt, then `npm test` failing twice and `npm install dep` passing */
const sessionFile = (id: string, error = "Error: cannot find module 'dep'"): string[] => {
  const call = (n: string, command: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "thinking", thinking: "…" }, { type: "toolCall", id: n, name: "bash", arguments: { command, i: "x" } }] } });
  const done = (n: string, isError: boolean, text: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "toolResult", toolName: "bash", toolCallId: n, isError, content: [{ type: "text", text }] } });
  return [
    JSON.stringify({ type: "session", id, cwd: "C:\\work\\app", timestamp: at, version: 3 }),
    JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text: "run the tests" }] } }),
    call("c1", "npm test"),
    done("c1", true, error),
    "{not json",
    JSON.stringify({ type: "custom", customType: "x", data: {} }),
    call("c2", "npm test"),
    done("c2", true, error),
    call("c3", "npm install dep"),
    done("c3", false, "added 1 package"),
  ];
};

describe("ompSessionRows: OMP session history → the rows the live adapter logs", () => {
  test("prompts, tool calls and results carry the header's session and cwd; malformed and non-message entries are skipped", () => {
    const edit = JSON.stringify({ type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/a.ts", input: "…" } }] } });
    const early = JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text: "before header" }] } });
    const { session, cwd, rows } = ompSessionRows([early, ...sessionFile("s1"), edit]);
    expect(session).toBe("s1");
    expect(cwd).toBe("C:\\work\\app");
    expect(rows.map((r) => r.kind)).toEqual(["prompt", "tool", "result", "tool", "result", "tool", "result", "tool"]);
    expect(rows[1]).toMatchObject({ kind: "tool", tool: "bash", command: "npm test", call: "c1", session: "s1", root: "C:\\work\\app" });
    expect(rows[2]).toMatchObject({ kind: "result", tool: "bash", error: true, text: "Error: cannot find module 'dep'", call: "c1" });
    expect(rows[7]).toMatchObject({ kind: "tool", tool: "edit", path: "src/a.ts", call: "e1" });
  });

  test("the live writer's 300-char cap applies unless disabled", () => {
    const long = `Error: ${"x".repeat(400)}`;
    const capped = ompSessionRows(sessionFile("s1", long)).rows.find((r) => r.kind === "result");
    const full = ompSessionRows(sessionFile("s1", long), false).rows.find((r) => r.kind === "result");
    expect(capped?.kind === "result" && capped.text.length).toBe(300);
    expect(full?.kind === "result" && full.text).toBe(long);
  });

  test("full mode drops only the cap: secrets are still scrubbed", () => {
    const secret = `ghp_${"a".repeat(36)}`;
    const full = ompSessionRows(sessionFile("s1", `Error: token ${secret}`), false).rows.find((r) => r.kind === "result");
    expect(full?.kind === "result" && full.text).not.toContain("ghp_");
  });

  test("tool rows backfill sorted argument key names from toolCall.arguments (§9 args)", () => {
    const line = (arguments_: unknown, id = "c9") => JSON.stringify({ type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "toolCall", id, name: "service", arguments: arguments_ }] } });
    const { rows } = ompSessionRows([
      JSON.stringify({ type: "session", id: "s9", cwd: "C:\\work\\app", timestamp: at, version: 3 }),
      line({ mode: "stop", spec: { deep: true } }),
      line("not an object", "c10"),
      line(undefined, "c11"),
    ]);
    const tools = rows.filter((r): r is Extract<LogRow, { kind: "tool" }> => r.kind === "tool");
    expect(tools[0]!.args).toEqual(["mode", "spec"]); // nested keys never appear, values never stored
    expect(tools[1]!.args).toBeUndefined();
    expect(tools[2]!.args).toBeUndefined();
  });

  test("two harvested sessions with the same failure and fix mine an admitted remedy; one session mines none", () => {
    const rows = (...ids: string[]) => ids.flatMap((id) => ompSessionRows(sessionFile(id)).rows);
    const fixes = (r: LogRow[]) =>
      learn(r, { root: "C:\\work\\app", learnedDir: "unused", key: "abc123def456", existing: [] }).map((p) => (p.kind === "create" ? /fixed by: (.*)/.exec(p.content)?.[1] : undefined)).filter(Boolean);
    expect(fixes(rows("s1"))).toEqual([]);
    expect(fixes(rows("s1", "s2"))).toEqual(["npm install dep"]);
  });

  test("a string-valued user prompt is kept as a prompt row (steers land like this in stored history)", () => {
    const lines = [
      JSON.stringify({ type: "session", id: "s1", cwd: "C:\\work\\app", timestamp: at, version: 3 }),
      JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: "do the thing" } }),
    ];
    expect(ompSessionRows(lines).rows).toEqual([{ ts: Date.parse(at), kind: "prompt", text: "do the thing", session: "s1", root: "C:\\work\\app" }]);
  });

  test("a harvested correction needs the instruction in two sessions (#49)", () => {
    const correction = JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text: "no, use pnpm instead" }] } });
    const mine = (...ids: string[]) =>
      learn(
        ids.flatMap((id) => ompSessionRows([...sessionFile(id), correction]).rows),
        { root: "C:\\work\\app", learnedDir: "unused", key: "abc123def456", existing: [] },
      ).filter((p) => p.kind === "create" && p.content.includes("Earlier correction after `npm`: Use pnpm instead."));
    expect(mine("s1")).toHaveLength(0);
    const both = mine("s1", "s2");
    expect(both).toHaveLength(1);
    expect(both[0]!.reason).toContain("(instruction in 2 sessions)");
  });

  test("this run's own create proposal covers the cluster it matches", () => {
    const rows = [...ompSessionRows(sessionFile("s1")).rows, ...ompSessionRows(sessionFile("s2")).rows];
    const opts = { root: "C:\\work\\app", learnedDir: "unused", key: "abc123def456", existing: [] };
    const proposals = learn(rows, opts);
    expect(proposals.some((p) => p.kind === "create")).toBe(true);
    const existing = proposals.flatMap((p) => (p.kind === "create" ? [p] : [])).map((p) => parseReflex(p.content, p.path, "project")).flatMap((r) => ("message" in r ? [] : [r]));
    const dep = (list: Cluster[]) => list.some((c) => c.examples.some((e) => e.includes("cannot find module")));
    expect(dep(clusters(rows, { root: opts.root, existing: [] }))).toBe(true); // without the run's proposals
    expect(dep(clusters(rows, { root: opts.root, existing }))).toBe(false); // with them
  });
});

describe("redactRemote: the printed label never carries credentials", () => {
  const vectors: [string, string][] = [
    ["https://host/repo.git?access_token=abc", "https://host/repo"],
    ["https://host/r.git#token=zzz", "https://host/r"],
    ["user:pw@host:o/r.git", "host:o/r"],
    // password with an "@" tail (the leak the old regex missed); concatenated so no
    // credential-shaped literal sits in source
    [["https://user:", "top", "secret", "@ss@host/r.git"].join(""), "https://host/r"],
    ["git@github.com:example-org/example-repo.git", "github.com:example-org/example-repo"],
    ["ssh://git@github.com/example-org/example-repo.git", "ssh://github.com/example-org/example-repo"],
  ];

  test("userinfo, query and fragment are stripped from every remote form", () => {
    for (const [url, expected] of vectors) expect(redactRemote(url)).toBe(expected);
    for (const [, out] of vectors) expect(out).not.toMatch(/[?#]|user:|@host/);
  });

  test("a credential-free remote keeps its bytes but for the .git suffix", () => {
    expect(redactRemote("https://github.com/example-org/example-repo.git")).toBe("https://github.com/example-org/example-repo");
    expect(redactRemote("C:\\work\\repo.git")).toBe("C:\\work\\repo");
  });
});

describe("loadOmpHistory: evidence pools from a sessions directory", () => {
  /** sessions dir with files for two non-repo cwds; file i is modified at day i, its rows start at hour i */
  const corpus = () => {
    const base = mkdtempSync(join(tmpdir(), "reflex-hist-"));
    tmpDirs.push(base);
    const [a, b, dir] = ["wt-a", "wt-b", "sessions"].map((n) => join(base, n));
    for (const d of [a!, b!, join(dir!, "nested")]) mkdirSync(d, { recursive: true });
    const files: [string, string, number][] = [["s1", a!, 1], ["s2", b!, 2], ["s3", a!, 3]];
    for (const [id, cwd, i] of files) {
      const ts = new Date(Date.UTC(2026, 9, 1, i)).toISOString();
      const path = join(dir!, i === 3 ? "nested" : "", `${id}.jsonl`);
      writeFileSync(path, [
        JSON.stringify({ type: "session", id, cwd, timestamp: ts }),
        JSON.stringify({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text: `go ${id}` }] } }),
      ].join("\n"));
      utimesSync(path, i * 86_400, i * 86_400);
    }
    return { a: normalizeRoot(a!), b: normalizeRoot(b!), dir: dir! };
  };

  test("pools by project (no remote: the cwd), per worktree, or all together; newest files first", () => {
    const { a, b, dir } = corpus();
    const repo = loadOmpHistory({ dir, limit: 10 });
    expect(repo.groups.map((g) => [g.label, g.sessions.map((s) => s.session)])).toEqual([[a, ["s1", "s3"]], [b, ["s2"]]]);
    expect(repo.groups[0]!.sessions[0]!.rows[0]).toMatchObject({ kind: "prompt", root: undefined }); // pooled rows are lane-less
    const all = loadOmpHistory({ dir, limit: 10, pool: "all" });
    expect(all.groups.map((g) => g.sessions.map((s) => s.session))).toEqual([["s1", "s2", "s3"]]); // chronological within a pool
    const cwd = loadOmpHistory({ dir, limit: 10, pool: "cwd" });
    expect(normalizeRoot((cwd.groups[0]!.sessions[0]!.rows[0] as Extract<LogRow, { kind: "prompt" }>).root!)).toBe(a); // lanes keep their root
    expect(loadOmpHistory({ dir, limit: 2, pool: "all" }).groups[0]!.sessions.map((s) => s.session)).toEqual(["s2", "s3"]); // newest 2 files
  });

  test("until freezes the corpus: files modified at or after it are skipped", () => {
    const { dir } = corpus();
    const frozen = loadOmpHistory({ dir, limit: 10, pool: "all", until: 3 * 86_400_000 });
    expect(frozen).toMatchObject({ files: 2, read: 2 });
    expect(frozen.groups[0]!.sessions.map((s) => s.session)).toEqual(["s1", "s2"]);
  });
});

describe("remoteOf through loadOmpHistory: how a session's cwd is pooled", () => {
  /** a sessions dir holding one OMP session file per [id, cwd], session i modified at day i */
  const sessionsDir = (...sessions: [string, string][]): string => {
    const dir = mkdtempSync(join(tmpdir(), "reflex-hist-remote-"));
    tmpDirs.push(dir);
    sessions.forEach(([id, cwd], i) => {
      const ts = new Date(Date.UTC(2026, 9, 1, i + 1)).toISOString();
      const path = join(dir, `${id}.jsonl`);
      writeFileSync(path, [
        JSON.stringify({ type: "session", id, cwd, timestamp: ts }),
        JSON.stringify({ type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text: `go ${id}` }] } }),
      ].join("\n"));
      utimesSync(path, (i + 1) * 86_400, (i + 1) * 86_400);
    });
    return dir;
  };
  const base = (): string => {
    const d = mkdtempSync(join(tmpdir(), "reflex-hist-wt-"));
    tmpDirs.push(d);
    return d;
  };
  const repo = (parent: string, name: string, url?: string): string => {
    const d = join(parent, name);
    mkdirSync(d);
    execFileSync("git", ["-C", d, "init"]);
    if (url) execFileSync("git", ["-C", d, "remote", "add", "origin", url]);
    return d;
  };

  test("sibling worktrees of one repository pool under its redacted remote; no remote falls back to the path", () => {
    const b = base();
    const wa = repo(b, "wa", "https://git@github.com/example-org/example-repo.git");
    const wb = repo(b, "wb", "https://github.com/example-org/example-repo.git");
    const plain = repo(b, "plain");
    const h = loadOmpHistory({ dir: sessionsDir(["s1", wa], ["s2", wb]), limit: 10 });
    expect(h.groups).toHaveLength(1);
    expect(h.groups[0]?.label).toBe("https://github.com/example-org/example-repo");
    expect(h.groups[0]?.sessions.map((s) => s.session)).toEqual(["s1", "s2"]);
    expect(loadOmpHistory({ dir: sessionsDir(["s3", plain]), limit: 10 }).groups[0]?.label).toBe(normalizeRoot(plain));
  });

  test("a git failure that is neither a missing origin nor a missing repo throws instead of silently mis-pooling", () => {
    // the intermittent failure: one transient git error (a lock, a scan, an unreadable read) hit the
    // bare catch, cached "no remote" and split one repository's sessions into a wrong path group
    const b = base();
    const wa = repo(b, "wa", "https://github.com/example-org/example-repo.git");
    const wb = repo(b, "wb", "https://github.com/example-org/example-repo.git");
    // a deterministic stand-in for the transient: git exits 128 "bad config line" — the repo and its
    // remote exist, git just cannot deliver a verdict, which is neither "no origin" nor "not a repo"
    appendFileSync(join(wa, ".git", "config"), "\n[not a config line\n");
    expect(() => loadOmpHistory({ dir: sessionsDir(["s1", wa], ["s2", wb]), limit: 10 })).toThrow(wa);
  });

  test("a fatal that merely names a tricky path is not a decided answer: diagnostics anchor, substrings do not", () => {
    const wa = repo(base(), "wa", "https://github.com/example-org/example-repo.git");
    // git's fatal names the included file, so the decided-answer phrases sit inside a path of
    // "fatal: bad config line 1 in file .git/../not a git repository.config" — a substring match
    // there would silently pool this repo under its path instead of throwing
    writeFileSync(join(wa, "not a git repository.config"), "this is %not% config\n");
    appendFileSync(join(wa, ".git", "config"), "[include]\n\tpath = ../not a git repository.config\n");
    expect(() => loadOmpHistory({ dir: sessionsDir(["s1", wa]), limit: 10 })).toThrow(wa);
  });

  test("a vanished root and a deleted worktree still decide no remote: path pooling, never a throw", () => {
    const b = base();
    const gone = join(b, "gone"); // "fatal: cannot change to '…': No such file or directory"
    const broken = join(b, "broken"); // a .git pointer into a removed gitdir: "fatal: not a git repository: <gitdir>"
    mkdirSync(broken);
    writeFileSync(join(broken, ".git"), `gitdir: ${join(b, "gone-gitdir")}\n`);
    const labels = loadOmpHistory({ dir: sessionsDir(["s1", gone], ["s2", broken]), limit: 10 }).groups.map((g) => g.label).sort();
    expect(labels).toEqual([normalizeRoot(broken), normalizeRoot(gone)].sort());
  });

  test("a .git pointer into a gitdir that still exists is undecided: it throws naming the root, never pools under the path (#196)", () => {
    // git words a gitdir it cannot use (unreadable, or not a repo) exactly as it words a deleted one,
    // so the diagnostic alone cannot tell them apart: only a gitdir that is verifiably gone decides
    const b = base();
    const live = join(b, "live-gitdir");
    mkdirSync(live); // exists, but git cannot read it as a repository
    const absolute = join(b, "absolute");
    mkdirSync(absolute);
    writeFileSync(join(absolute, ".git"), `gitdir: ${live}\n`);
    expect(() => loadOmpHistory({ dir: sessionsDir(["s1", absolute]), limit: 10 })).toThrow(absolute);
    const relative = join(b, "relative"); // a relative gitdir resolves against the root, as git resolves it
    mkdirSync(relative);
    writeFileSync(join(relative, ".git"), "gitdir: ../live-gitdir\n");
    expect(() => loadOmpHistory({ dir: sessionsDir(["s2", relative]), limit: 10 })).toThrow(relative);
  });

  test("a relative .git pointer into a removed gitdir still decides no remote (#196)", () => {
    const b = base();
    const broken = join(b, "broken");
    mkdirSync(broken);
    writeFileSync(join(broken, ".git"), "gitdir: ../gone-gitdir\n");
    expect(loadOmpHistory({ dir: sessionsDir(["s1", broken]), limit: 10 }).groups.map((g) => g.label)).toEqual([normalizeRoot(broken)]);
  });

  test.skipIf(process.platform === "win32")("a gitdir is read as git reads it: against the checkout's real path, spaces kept (#196)", () => {
    // git resolves a relative gitdir from the physical checkout, not a symlink's lexical parent, and strips
    // only the line terminator: judging any other path would stat an unrelated directory and throw
    const b = base();
    const real = join(b, "real", "checkout");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, ".git"), "gitdir: ../gone-gitdir\n"); // real/gone-gitdir is absent
    mkdirSync(join(b, "aliases", "gone-gitdir"), { recursive: true }); // only the lexical target exists
    const alias = join(b, "aliases", "checkout");
    symlinkSync(real, alias);
    const spaced = join(b, "spaced");
    mkdirSync(spaced);
    mkdirSync(join(b, "gitdir")); // exists; the pointer names the absent "gitdir " with its space
    writeFileSync(join(spaced, ".git"), "gitdir: ../gitdir \n");
    const labels = loadOmpHistory({ dir: sessionsDir(["s1", alias], ["s2", spaced]), limit: 10 }).groups.map((g) => g.label).sort();
    expect(labels).toEqual([normalizeRoot(alias), normalizeRoot(spaced)].sort());
  });

  test("a cwd below a checkout is judged by the .git pointer git finds walking up (#196)", () => {
    // git discovers the nearest ancestor's .git, so a session started in a subdirectory gets the
    // same ambiguous answer as the checkout root: it must decide the same way
    const b = base();
    mkdirSync(join(b, "live-gitdir")); // exists, but git cannot read it as a repository
    const live = join(b, "live");
    mkdirSync(join(live, "src", "deep"), { recursive: true });
    writeFileSync(join(live, ".git"), "gitdir: ../live-gitdir\n");
    expect(() => loadOmpHistory({ dir: sessionsDir(["s1", join(live, "src", "deep")]), limit: 10 })).toThrow(join(live, "src", "deep"));
    const gone = join(b, "gone");
    mkdirSync(join(gone, "src"), { recursive: true });
    writeFileSync(join(gone, ".git"), "gitdir: ../gone-gitdir\n");
    expect(loadOmpHistory({ dir: sessionsDir(["s2", join(gone, "src")]), limit: 10 }).groups.map((g) => g.label)).toEqual([normalizeRoot(join(gone, "src"))]);
  });

  test("an unparsable .git file throws: a pointer that names no gitdir decides nothing (#196)", () => {
    const b = base();
    const garbled = join(b, "garbled");
    mkdirSync(garbled);
    writeFileSync(join(garbled, ".git"), "not a gitdir line\n");
    expect(() => loadOmpHistory({ dir: sessionsDir(["s1", garbled]), limit: 10 })).toThrow(garbled);
  });

  test("a .git pointer into a removed gitdir decides no remote in every git wording (#191)", () => {
    // git < 2.56 and git >= 2.56 word the same READ_GITFILE_ERR_NOT_A_REPO differently; the test above
    // exercises only the installed git, so pin both wordings here.
    expect(gitRemoteFailure(128, "fatal: not a git repository: /w/gone-gitdir\n")).toBe("no-remote");
    expect(gitRemoteFailure(128, "fatal: gitfile does not point to a valid repository: /w/broken/.git\n")).toBe("no-remote");
    expect(gitRemoteFailure(128, "fatal: cannot change to '/w/gone': No such file or directory\n")).toBe("unreachable");
    expect(gitRemoteFailure(1, "")).toBe("no-remote");
    // other gitfile faults (a corrupt pointer) say nothing about the remote: still undecided
    expect(gitRemoteFailure(128, "fatal: invalid gitfile format: /w/broken/.git\n")).toBe("undecided");
    expect(gitRemoteFailure(129, "fatal: gitfile does not point to a valid repository: /w/broken/.git\n")).toBe("undecided");
  });

  test.skipIf(process.platform === "win32")("git diagnostics are read in the C locale, so a translated git still decides no remote", () => {
    // A stand-in `git` answers in French unless the caller forces LC_ALL=C, as a localized git
    // does; the classifier only knows git's untranslated diagnostics.
    const bin = base();
    writeFileSync(join(bin, "git"), [
      "#!/bin/sh",
      'if [ "$LC_ALL" = "C" ]; then echo "fatal: not a git repository: /gone/gitdir" >&2; else echo "fatal: ce n\'est pas un dépôt git : /gone/gitdir" >&2; fi',
      "exit 128",
    ].join("\n") + "\n", { mode: 0o755 });
    const root = base();
    const saved = { PATH: process.env.PATH, LC_ALL: process.env.LC_ALL, LANGUAGE: process.env.LANGUAGE };
    try {
      process.env.PATH = `${bin}:${saved.PATH ?? ""}`;
      process.env.LC_ALL = "fr_FR.UTF-8";
      process.env.LANGUAGE = "fr";
      expect(loadOmpHistory({ dir: sessionsDir(["s1", root]), limit: 10 }).groups.map((g) => g.label)).toEqual([normalizeRoot(root)]);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test.skipIf(process.platform !== "win32")("a root that exists but git cannot enter throws; presence makes it undecidable", () => {
    // git says "fatal: cannot change to '…': Permission denied" while the directory still stands:
    // unlike a vanished root this one might hold a repo, so it must throw, never pool under the path
    const locked = join(base(), "locked");
    mkdirSync(locked);
    const login = process.env.USERNAME!;
    try {
      spawnSync("icacls", [locked, "/deny", `${login}:(RX)`]);
      expect(() => loadOmpHistory({ dir: sessionsDir(["s1", locked]), limit: 10 })).toThrow(locked);
    } finally {
      spawnSync("icacls", [locked, "/remove:d", login]); // restore before afterEach tries to rmSync
    }
  });
});

describe("work correlation backfill (SPEC §9): harvest binds like the live writer", () => {
  const PATTERN = String.raw`\b(?<thread>thr_[A-Za-z0-9][A-Za-z0-9_-]{7,63})(?:/(?<task>[A-Za-z0-9][A-Za-z0-9._-]{0,63}))?`;
  const at = "2026-10-18T00:00:00.000Z";
  const header = (id: string) => JSON.stringify({ type: "session", id, cwd: "C:\\work\\app", timestamp: at, version: 3 });
  const user = (text: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] } });
  const call = (n: string, command: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "toolCall", id: n, name: "bash", arguments: { command } }] } });
  const done = (n: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "toolResult", toolName: "bash", toolCallId: n, isError: false, content: [{ type: "text", text: "ok" }] } });
  const prose = (text: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "text", text }] } });
  const work = (rows: LogRow[]) => rows.map((r) => [r.kind, (r as { thread?: string }).thread ?? null, (r as { task?: string }).task ?? null]);

  test("binds from the original prompt text before the 300-char cap, and stamps tool, result and stop rows", () => {
    const lines = [header("s1"), user(`${".".repeat(400)} <acme_task ref="thr_abcdefgh/k1"/>`), call("c1", "pnpm build"), done("c1"), prose("Built."), user("now test")];
    const { rows } = ompSessionRows(lines, true, PATTERN);
    expect((rows[0] as Extract<LogRow, { kind: "prompt" }>).text).not.toContain("thr_abcdefgh"); // the capped row text lost the id ...
    expect(work(rows)).toEqual([ // ... but the binding came from the raw text, in live row order
      ["prompt", "thr_abcdefgh", "k1"],
      ["tool", "thr_abcdefgh", "k1"],
      ["result", "thr_abcdefgh", "k1"],
      ["stop", "thr_abcdefgh", "k1"],
      ["prompt", "thr_abcdefgh", "k1"],
    ]);
  });

  test("a second session header in one file starts unbound; no pattern means no fields", () => {
    const lines = [header("s1"), user("thr_abcdefgh go"), header("s2"), user("go on"), call("c1", "ls")];
    expect(work(ompSessionRows(lines, true, PATTERN).rows)).toEqual([["prompt", "thr_abcdefgh", null], ["prompt", null, null], ["tool", null, null]]);
    expect(ompSessionRows(lines, true).rows.some((r) => "thread" in r || "task" in r)).toBe(false);
  });

  test("loadOmpHistory passes the pattern through to every session it reads", () => {
    const dir = mkdtempSync(join(tmpdir(), "reflex-hist-work-"));
    tmpDirs.push(dir);
    writeFileSync(join(dir, "s1.jsonl"), [header("s1"), user("thr_abcdefgh/k2 do it"), call("c1", "ls")].join("\n"));
    const rows = loadOmpHistory({ dir, limit: 10, pool: "all", workPattern: PATTERN }).groups[0]!.sessions[0]!.rows;
    expect(work(rows)).toEqual([["prompt", "thr_abcdefgh", "k2"], ["tool", "thr_abcdefgh", "k2"]]);
  });
});
