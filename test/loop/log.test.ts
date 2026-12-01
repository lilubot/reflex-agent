import * as realFs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseReflex } from "../../src/core";
import { globalProposals, identityDigest, openLog } from "../../src/loop";
import * as realScrub from "../../src/loop/scrub";
import { DEFAULT_CONFIG } from "../../src/types";

const tmpDirs: string[] = [];
const home = (): string => { const h = mkdtempSync(join(tmpdir(), "reflex-log-")); tmpDirs.push(h); return h; };
afterEach(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); tmpDirs.length = 0; });


describe("openLog", () => {
  test("creates <home>/log and appends readable JSONL", () => {
    const h = home();
    const log = openLog(h, "abc123");
    expect(existsSync(join(h, "log"))).toBe(true);
    log.append({ ts: 1, kind: "prompt", text: "hi" });
    log.append({ ts: 2, kind: "session", project: "abc123", active: 1, shadow: 0 });
    expect(log.read()).toHaveLength(2);
    expect(readFileSync(log.path, "utf8").split("\n").filter(Boolean)).toHaveLength(2);
  });

  test("caps text/snippet/command/path/session at 300 chars on write", () => {
    const h = home();
    const log = openLog(h, "k");
    const long = "x".repeat(500);
    log.append({ ts: 1, kind: "prompt", text: long });
    log.append({ ts: 2, kind: "tool", tool: "Bash", command: long, path: long });
    log.append({ ts: 3, kind: "result", tool: "Bash", error: true, text: long });
    log.append({ ts: 4, kind: "fired", reflex: "r", hash: "h", event: "tool", action: "block", shadow: false, delivered: true, snippet: long, session: long });
    const rows = log.read();
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ kind: "prompt", text: "x".repeat(300) });
    expect(rows[1]).toMatchObject({ kind: "tool", command: "x".repeat(300), path: "x".repeat(300) });
    expect(rows[2]).toMatchObject({ kind: "result", text: "x".repeat(300) });
    expect(rows[3]).toMatchObject({ kind: "fired", snippet: "x".repeat(300), session: "x".repeat(300) });
    expect(rows[1]).toMatchObject({ tool: "Bash" }); // non-capped fields untouched
  });

  test("read() skips malformed lines and keeps valid ones", () => {
    const h = home();
    const log = openLog(h, "k");
    writeFileSync(log.path, 'not json\n\n{"ts":1,"kind":"prompt","text":"hi"}\n{"ts":"x"}\n{"ts":2,"kind":"nonsense"}\n{"kind":"prompt","text":"no ts"}\n');
    expect(log.read()).toEqual([{ ts: 1, kind: "prompt", text: "hi" }]);
  });

  test("read() on missing file returns []", () => {
    const log = openLog(home(), "never");
    expect(log.read()).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("new log files and directories are owner-only on POSIX", () => {
    const h = home();
    const log = openLog(h, "priv");
    const dirMode = statSync(join(h, "log")).mode & 0o777;
    const fileMode = statSync(log.path).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);
  });

  test("scrubs secrets and home path before applying the 300-char cap (#81)", () => {
    const h = home();
    const log = openLog(h, "scrub");
    const pad = "x".repeat(285);
    log.append({
      ts: 1,
      kind: "tool",
      tool: "bash",
      command: `${pad} ghp_000000000000 OPENAI_API_KEY=sk-ant-000000000000`,
    });
    const [row] = log.read();
    expect(row?.kind).toBe("tool");
    if (row?.kind === "tool") {
      expect(row.command).toBe(`${pad} [redacted] OPE`);
      expect(row.command).not.toContain("ghp_");
      expect(row.command).not.toContain("sk-ant-");
    }
  });
});
// ---- full-remediation A5 -------------------------------------------------------------------
// Interception seams are installed with mock.module BEFORE the consumer under test is imported
// (fresh `?tag` copy), and every test asserts that the seam was actually exercised, so a seam
// that Bun fails to apply makes the test fail loudly instead of passing vacuously.
const REAL_FS = { ...realFs }; // snapshot: the live namespace is rebound while a mock is installed
const REAL_SCRUB = { ...realScrub };
const srcPath = (rel: string): string => fileURLToPath(new URL(`../../src/${rel}`, import.meta.url));
const srcHref = (rel: string, tag: string): string => `${pathToFileURL(srcPath(rel)).href}?${tag}`;

/**
 * node:fs seam. `bytes(path)` = bytes returned to callers by readFileSync/readSync for that path
 * (the agreed observable I/O seam for bounded reads). `race` simulates a concurrent writer: the
 * first time the consumer touches `race.path` (existsSync/openSync/writeFileSync) the writer
 * creates the file with `race.content` first, and an existsSync issued by that touch still
 * answers "missing" (a stale check).
 */
function installFsSeam(race?: { path: string; content: string }) {
  const bytes = new Map<string, number>();
  const fdPath = new Map<number, string>();
  let raced = false;
  const key = (p: unknown): string | undefined => (typeof p === "string" ? resolve(p) : p instanceof URL ? resolve(fileURLToPath(p)) : undefined);
  const add = (p: string | undefined, n: number): void => { if (p !== undefined) bytes.set(p, (bytes.get(p) ?? 0) + n); };
  /** returns true when this very touch fired the concurrent writer */
  const touch = (p: unknown): boolean => {
    if (!race || raced || key(p) !== resolve(race.path)) return false;
    raced = true;
    REAL_FS.writeFileSync(race.path, race.content);
    return true;
  };
  const wrapped = {
    ...REAL_FS,
    existsSync: (p: any): boolean => { const fired = touch(p); const real = REAL_FS.existsSync(p); return fired ? false : real; },
    openSync: (p: any, ...a: any[]): number => { touch(p); const fd = (REAL_FS.openSync as any)(p, ...a); const k = key(p); if (k !== undefined) fdPath.set(fd, k); return fd; },
    writeFileSync: (p: any, ...a: any[]): void => { touch(p); (REAL_FS.writeFileSync as any)(p, ...a); },
    readFileSync: (p: any, ...a: any[]): any => { const r = (REAL_FS.readFileSync as any)(p, ...a); add(key(p), typeof r === "string" ? Buffer.byteLength(r) : r.length); return r; },
    readSync: (fd: number, ...a: any[]): number => { const n = (REAL_FS.readSync as any)(fd, ...a); if (n > 0) add(fdPath.get(fd), n); return n; },
  };
  mock.module("node:fs", () => ({ ...wrapped, default: wrapped }));
  return {
    bytes: (p: string): number => bytes.get(resolve(p)) ?? 0,
    raced: (): boolean => raced,
    restore: (): void => { mock.module("node:fs", () => ({ ...REAL_FS, default: REAL_FS })); },
  };
}

describe("openLog — first-open race and scrubbing (full-remediation A5)", () => {
  test("first open never truncates a log a concurrent writer creates between the existence check and creation", async () => {
    const h = home();
    const dir = join(h, "log");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "race.jsonl");
    const line = '{"ts":1,"kind":"prompt","text":"keep me"}\n';
    const seam = installFsSeam({ path, content: line });
    try {
      const fresh = await import(srcHref("loop/log.ts", "first-open-race"));
      fresh.openLog(h, "race");
    } finally {
      seam.restore();
    }
    expect(seam.raced()).toBe(true); // interleaving occurred: the writer created the file after the opener's first look
    expect(REAL_FS.readFileSync(path, "utf8")).toBe(line); // ...and the opener did not truncate it
  });

  test("append scrubs each row exactly once and persists the redacted text", async () => {
    const scrubPath = srcPath("loop/scrub.ts");
    let calls = 0;
    mock.module(scrubPath, () => ({ ...REAL_SCRUB, scrubRow: (row: any, homeDir?: string) => { calls++; return (REAL_SCRUB.scrubRow as any)(row, homeDir); } }));
    let persisted = "";
    try {
      const fresh = await import(srcHref("loop/log.ts", "scrub-once"));
      const log = fresh.openLog(home(), "once");
      log.append({ ts: 1, kind: "prompt", text: "use ghp_000000000000 now" });
      persisted = REAL_FS.readFileSync(log.path, "utf8");
    } finally {
      mock.module(scrubPath, () => REAL_SCRUB);
    }
    expect(calls).toBe(1); // 0 would mean the seam was not applied; 2 is today's append + capRow double scrub
    expect(persisted).toContain("[redacted]");
    expect(persisted).not.toContain("ghp_");
  });

  test("values after credential flags are redacted on write in both = and separated forms; neighbours survive", () => {
    const log = openLog(home(), "flags");
    log.append({ ts: 1, kind: "tool", tool: "bash", command: "deploy --token plainvalue-one --password=plainvalue-two --client-secret plainvalue-three --token-count 5 --region eu-west-1" });
    const raw = readFileSync(log.path, "utf8");
    expect(raw).not.toContain("plainvalue");
    const [row] = log.read();
    expect(row?.kind === "tool" && row.command).toBe("deploy --token [redacted] --password=[redacted] --client-secret [redacted] --token-count 5 --region eu-west-1");
  });

  test("§9 args are key names, not values: credential-looking key names are stored untouched (guard)", () => {
    const log = openLog(home(), "keys");
    log.append({ ts: 1, kind: "tool", tool: "bash", args: ["password", "token", "verbose"] });
    const [row] = log.read();
    expect(row?.kind === "tool" && row.args).toEqual(["password", "token", "verbose"]);
  });
});

describe("global learning reads (full-remediation A5)", () => {
  const RULE = "---\non: result\nmatch: text~missing dep\ndo: inject\nonce: session\nstate: active\n---\nInstall the dep first.\n";
  const KEYS = ["aaaaaaaaaaaa", "bbbbbbbbbbbb"];
  const config = { ...DEFAULT_CONFIG, outcomeMinSamples: 3 };
  const MiB = 1024 * 1024;
  let n = 0;
  const run = (command: string, error: boolean, text: string, session: string) => {
    const call = `d${++n}`;
    return [
      { ts: n, kind: "tool" as const, tool: "bash", command, call, session },
      { ts: n, kind: "result" as const, tool: "bash", error, text: error ? text : "ok", call, session },
    ];
  };
  /** a project whose learned rule beat its holdout (same shape as distill-global's fixture) */
  function winner(h: string, key: string): void {
    const dir = join(h, "learned", key);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "dep.md"), RULE);
    const parsed = parseReflex(RULE, join(dir, "dep.md"), "project");
    if ("message" in parsed) throw new Error(parsed.message);
    const log = openLog(h, key);
    for (let i = 0; i < 6; i++) {
      const treated = i < 3;
      const session = `${key}-${i}`;
      const call = `${key}-fail-${i}`;
      log.append({ ts: i, kind: "tool", tool: "bash", command: "npm test", call, session });
      log.append({ ts: i, kind: "result", tool: "bash", error: true, text: "Error: missing dep", call, session });
      log.append({ ts: i, kind: "fired", reflex: "dep", hash: parsed.hash, event: "result", action: "inject", shadow: !treated, delivered: treated, ...(treated ? {} : { holdout: true }), snippet: "Install the dep first.", call, session });
      for (const row of run("npm test", !treated, "Error: missing dep", session)) log.append(row);
    }
  }
  const fixture = (): string => { const h = home(); for (const k of KEYS) winner(h, k); return h; };
  const logOf = (h: string, key: string): string => join(h, "log", `${key}.jsonl`);
  const propose = (h: string) => globalProposals({ home: h, config, existing: [] });
  /** a syntactically valid log row whose single line is `bytes` long */
  const validRow = (bytes: number): string => `${JSON.stringify({ ts: 99, kind: "prompt", text: "x".repeat(bytes) })}\n`;
  const identityOf = (): string => {
    const r = parseReflex(RULE, "x.md", "project");
    if ("message" in r) throw new Error(r.message);
    return identityDigest(r);
  };

  test("control: the clean two-project fixture proposes", () => {
    expect(propose(fixture())).toHaveLength(1);
  });

  test("control: a valid row just under the 4 MiB line bound is still evidence", () => {
    const h = fixture();
    expect(propose(h)).toHaveLength(1);
    REAL_FS.appendFileSync(logOf(h, KEYS[0]!), validRow(3 * MiB));
    expect(propose(h)).toHaveLength(1);
  });

  test("completeness guard: a verdict tombstone after 65 MiB of blank padding still blocks promotion", () => {
    const h = fixture();
    expect(propose(h)).toHaveLength(1); // the fixture proposes before the tombstone lands
    REAL_FS.appendFileSync(logOf(h, KEYS[0]!), Buffer.alloc(65 * MiB, 10));
    openLog(h, KEYS[0]!).append({ ts: 100, kind: "verdict", reflex: "dep", hash: "h", identity: identityOf(), reason: "rejected" });
    expect(propose(h)).toEqual([]);
  }, 30_000);

  test("a syntactically valid row beyond 4 MiB makes that project's log incomplete evidence (size, not JSON validity)", () => {
    const h = fixture();
    expect(propose(h)).toHaveLength(1);
    REAL_FS.appendFileSync(logOf(h, KEYS[0]!), validRow(5 * MiB));
    expect(propose(h)).toEqual([]);
  });

  test("an oversize log is rejected without being read past the line bound (readFileSync/readSync byte seam)", () => {
    const h = fixture();
    const target = logOf(h, KEYS[0]!);
    const seam = installFsSeam();
    let baseline = 0;
    let after = 0;
    let result: unknown[] = [];
    try {
      expect(propose(h)).toHaveLength(1);
      baseline = seam.bytes(target);
      REAL_FS.appendFileSync(target, validRow(12 * MiB));
      result = propose(h);
      after = seam.bytes(target) - baseline;
    } finally {
      seam.restore();
    }
    expect(baseline).toBeGreaterThan(0); // the seam observed the clean read: reads below are counted for real
    expect(result).toEqual([]);
    expect(after).toBeLessThanOrEqual(6 * MiB); // 4 MiB line bound + 2 MiB of read granularity; today the whole 12 MiB file is materialized
  }, 30_000);
});
