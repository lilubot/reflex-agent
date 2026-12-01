import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { poolVerdicts, readPool, type VerdictCursor } from "../../src/loop/log";
import { rejectedIdentities } from "../../src/loop/learn";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
  homes.length = 0;
});
const home = (): string => {
  const h = mkdtempSync(join(tmpdir(), "reflex-pool-"));
  homes.push(h);
  mkdirSync(join(h, "log"));
  return h;
};
const row = (o: Record<string, unknown>): string => `${JSON.stringify({ ts: 1, session: "s", ...o })}\n`;
const verdict = (identity: string) => row({ kind: "verdict", identity, reflex: "x", hash: "h" });
const prompt = (text: string) => row({ kind: "prompt", text });
const fullScan = (h: string) => rejectedIdentities(readPool(h).rows);

describe("poolVerdicts: delivery-time verdicts without re-reading the pool (#57)", () => {
  test("matches the full pool scan, and a later call reads only the appended bytes", () => {
    const h = home();
    writeFileSync(join(h, "log", "aaa.jsonl"), prompt("x".repeat(5000)) + verdict("id-a"));
    writeFileSync(join(h, "log", "bbb.jsonl"), prompt("y"));
    const cursor: VerdictCursor = new Map();
    const first = poolVerdicts(h, cursor);
    expect(first.errors).toEqual([]);
    expect([...first.identities]).toEqual([...fullScan(h)]);
    const appended = verdict("id-b");
    appendFileSync(join(h, "log", "bbb.jsonl"), appended);
    const second = poolVerdicts(h, cursor);
    expect(second.bytesRead).toBe(Buffer.byteLength(appended)); // not the 5 KB already seen
    expect([...second.identities].sort()).toEqual([...fullScan(h)].sort());
    expect(poolVerdicts(h, cursor).bytesRead).toBe(0); // nothing new: stat only
  });

  test("a verdict written by another project's session is seen on the next event", () => {
    const h = home();
    writeFileSync(join(h, "log", "aaa.jsonl"), prompt("p"));
    const cursor: VerdictCursor = new Map();
    expect(poolVerdicts(h, cursor).identities.size).toBe(0);
    writeFileSync(join(h, "log", "ccc.jsonl"), verdict("foreign"));
    expect([...poolVerdicts(h, cursor).identities]).toEqual(["foreign"]);
  });

  test("an invalid row makes the pool incomplete, like the full scan", () => {
    const h = home();
    writeFileSync(join(h, "log", "aaa.jsonl"), verdict("id-a"));
    const cursor: VerdictCursor = new Map();
    poolVerdicts(h, cursor);
    appendFileSync(join(h, "log", "aaa.jsonl"), "{not json}\n");
    expect(readPool(h).errors).toEqual(["aaa.jsonl:2: invalid log row (malformed JSON)"]);
    expect(poolVerdicts(h, cursor).errors).toEqual(["aaa.jsonl:2: invalid log row (malformed JSON)"]);
    expect(poolVerdicts(h, cursor).errors).toEqual(["aaa.jsonl:2: invalid log row (malformed JSON)"]); // sticky until rewritten
  });

  test("a rejected row names its 1-based line and reason in both readers (#254)", () => {
    const h = home();
    writeFileSync(join(h, "log", "aaa.jsonl"), prompt("p") + verdict("id-a") + row({ kind: "bogus" }));
    const expected = [`aaa.jsonl:3: invalid log row (unknown kind "bogus")`];
    expect(readPool(h).errors).toEqual(expected);
    expect(poolVerdicts(h, new Map()).errors).toEqual(expected);
  });

  test("an appended bad row reports its line, counting lines the cursor already consumed (#254)", () => {
    const h = home();
    const path = join(h, "log", "aaa.jsonl");
    writeFileSync(path, prompt("p") + verdict("id-a"));
    const cursor: VerdictCursor = new Map();
    expect(poolVerdicts(h, cursor).errors).toEqual([]); // two valid lines consumed
    appendFileSync(path, row({ kind: "bogus" }));
    expect(poolVerdicts(h, cursor).errors).toEqual([`aaa.jsonl:3: invalid log row (unknown kind "bogus")`]);
  });

  test("a short read fails closed and the next call retries the file", () => {
    const h = home(), path = join(h, "log", "aaa.jsonl");
    writeFileSync(path, verdict("lost"));
    const cursor: VerdictCursor = new Map();
    const originalStat = fs.lstatSync;
    const stale = spyOn(fs, "lstatSync").mockImplementation(((candidate: fs.PathLike) => {
      const st = originalStat(candidate);
      if (String(candidate) === path) fs.truncateSync(path, 0);
      return st;
    }) as typeof fs.lstatSync);
    try {
      expect(poolVerdicts(h, cursor)).toMatchObject({
        errors: ["aaa.jsonl: unexpected end of log"], identities: new Set(),
      });
    } finally {
      stale.mockRestore();
    }
    writeFileSync(path, verdict("recovered"));
    expect(poolVerdicts(h, cursor)).toMatchObject({ errors: [], identities: new Set(["recovered"]) });
  });

  test("an unterminated final line is a write in progress: not an error, read once complete", () => {
    const h = home();
    const path = join(h, "log", "aaa.jsonl");
    const full = verdict("late");
    writeFileSync(path, full.slice(0, 10));
    const cursor: VerdictCursor = new Map();
    expect(poolVerdicts(h, cursor)).toMatchObject({ errors: [], identities: new Set() });
    appendFileSync(path, full.slice(10));
    expect([...poolVerdicts(h, cursor).identities]).toEqual(["late"]);
  });

  test("a rewritten (shrunk) log is re-read from the start; a deleted log forgets its verdicts", () => {
    const h = home();
    const path = join(h, "log", "aaa.jsonl");
    writeFileSync(path, prompt("z".repeat(500)) + verdict("old"));
    const cursor: VerdictCursor = new Map();
    expect([...poolVerdicts(h, cursor).identities]).toEqual(["old"]);
    writeFileSync(path, verdict("new"));
    expect([...poolVerdicts(h, cursor).identities]).toEqual(["new"]);
    rmSync(path);
    expect(poolVerdicts(h, cursor).identities.size).toBe(0);
  });
});

describe("a log path that is not a real directory is rejected, not read through (SPEC §7.1)", () => {
  test("an absent log directory stays an empty pool, never an error", () => {
    const h = home();
    rmSync(join(h, "log"), { recursive: true });
    const cursor: VerdictCursor = new Map();
    expect(poolVerdicts(h, cursor)).toMatchObject({ errors: [], identities: new Set() });
    expect(readPool(h)).toMatchObject({ rows: [], errors: [] });
  });

  test("a regular file at <home>/log is an error for both readers, and poolVerdicts clears the cursor", () => {
    const h = home();
    writeFileSync(join(h, "log", "aaa.jsonl"), verdict("id-a"));
    const cursor: VerdictCursor = new Map();
    poolVerdicts(h, cursor); // the cursor holds aaa.jsonl
    rmSync(join(h, "log"), { recursive: true });
    writeFileSync(join(h, "log"), verdict("impostor"));
    expect(readPool(h).errors).toContain("project log directory is not a real directory");
    const pool = poolVerdicts(h, cursor);
    expect(pool.errors).toContain("project log directory is not a real directory");
    expect(pool.identities.size).toBe(0);
    expect(cursor.size).toBe(0); // cleared: the impostor is not a pool
  });

  test.skipIf(process.platform === "win32")("a symlinked log directory is rejected by both readers, not read through", () => {
    const h = home();
    writeFileSync(join(h, "log", "aaa.jsonl"), verdict("id-a"));
    const cursor: VerdictCursor = new Map();
    poolVerdicts(h, cursor);
    const real = join(h, "real");
    mkdirSync(real);
    writeFileSync(join(real, "bbb.jsonl"), verdict("foreign"));
    rmSync(join(h, "log"), { recursive: true });
    symlinkSync(real, join(h, "log"));
    expect(readPool(h).errors).toContain("project log directory is not a real directory");
    const pool = poolVerdicts(h, cursor);
    expect(pool.errors).toContain("project log directory is not a real directory");
    expect(pool.identities.size).toBe(0);
    expect(cursor.size).toBe(0); // cleared: the link target is not the pool
  });
});

describe("an in-place rewrite at or past the old offset is re-read from the start", () => {
  test("a same-size rewrite past the prefix window is caught by the stored mtime", () => {
    const h = home();
    const path = join(h, "log", "aaa.jsonl");
    const padding = prompt("z".repeat(5000)); // the probed head stays byte-identical
    writeFileSync(path, padding + verdict("id-a"));
    const cursor: VerdictCursor = new Map();
    expect([...poolVerdicts(h, cursor).identities]).toEqual(["id-a"]);
    writeFileSync(path, padding + verdict("id-b")); // same inode, same size
    const st = statSync(path);
    utimesSync(path, st.atimeMs / 1000 + 1, st.mtimeMs / 1000 + 1); // deterministic on fast machines
    expect([...poolVerdicts(h, cursor).identities]).toEqual(["id-b"]);
  });

  test("a rewrite that regrows past the old offset is caught by the prefix fingerprint", () => {
    const h = home();
    const path = join(h, "log", "aaa.jsonl");
    writeFileSync(path, verdict("id-a") + prompt("p".repeat(200)));
    const cursor: VerdictCursor = new Map();
    expect([...poolVerdicts(h, cursor).identities]).toEqual(["id-a"]);
    // same inode and longer than the old offset: only the changed head bytes expose it
    writeFileSync(path, verdict("id-b") + prompt("q".repeat(400)));
    expect([...poolVerdicts(h, cursor).identities]).toEqual(["id-b"]);
  });

  test("an explicit logDir is read instead of <home>/log", () => {
    const h = home();
    const other = mkdtempSync(join(tmpdir(), "reflex-pool-other-"));
    homes.push(other);
    writeFileSync(join(other, "aaa.jsonl"), verdict("from-other"));
    expect([...poolVerdicts(h, new Map(), other).identities]).toEqual(["from-other"]);
    expect([...poolVerdicts(h, new Map()).identities]).toEqual([]);
  });
});

describe("poolVerdicts: bounded delivery for a naturally growing log (#129)", () => {
  // stream repeated valid lines so no multi-hundred-MiB string is ever held in memory;
  // é makes every line multi-byte, so chunk boundaries constantly split UTF-8 characters
  const streamRows = (path: string, bytes: number): void => {
    const block = Array.from({ length: 1500 }, () => row({ kind: "prompt", text: "é".repeat(200) })).join("");
    for (let written = 0; written < bytes; written += block.length) appendFileSync(path, block);
  };

  test("verdicts old and new stay visible in one >64 MiB valid log; readPool keeps its bound", () => {
    const h = home();
    const path = join(h, "log", "aaa.jsonl");
    writeFileSync(path, verdict("id-old"));
    streamRows(path, 66 * 1024 * 1024);
    appendFileSync(path, verdict("id-new"));
    const cursor: VerdictCursor = new Map();
    const v = poolVerdicts(h, cursor);
    expect(v.errors).toEqual([]);
    expect([...v.identities].sort()).toEqual(["id-new", "id-old"]);
    expect(v.bytesRead).toBe(statSync(path).size);
    expect(poolVerdicts(h, cursor).bytesRead).toBe(0); // warm call is stat-only again
    // the materialized pool keeps its explicit bound; delivery no longer depends on it
    expect(readPool(h).errors).toEqual(["aaa.jsonl: project log exceeds 64 MiB"]);
  }, 120_000);

  test("no aggregate refusal: pooled delivery reads past 256 MiB of valid logs", () => {
    const h = home();
    let total = 0;
    for (const name of ["aaa.jsonl", "bbb.jsonl", "ccc.jsonl", "ddd.jsonl"]) {
      const path = join(h, "log", name);
      writeFileSync(path, verdict(`id-${name[0]}`));
      streamRows(path, 65 * 1024 * 1024);
      appendFileSync(path, verdict(`id-${name[0]}-late`));
      total += statSync(path).size;
    }
    expect(total).toBeGreaterThan(256 * 1024 * 1024);
    const cursor: VerdictCursor = new Map();
    const v = poolVerdicts(h, cursor);
    expect(v.errors).toEqual([]);
    expect([...v.identities].sort()).toEqual(["id-a", "id-a-late", "id-b", "id-b-late", "id-c", "id-c-late", "id-d", "id-d-late"].sort());
  }, 240_000);

  test("a UTF-8 character split across the chunk boundary parses intact", () => {
    const h = home();
    const chunk = 1024 * 1024; // must match VERDICT_CHUNK in src/loop/log.ts
    const prefix = '{"ts":1,"kind":"verdict","identity":"';
    // the é's two bytes straddle the first chunk boundary: a per-chunk decode would mangle it
    const identity = "x".repeat(chunk - prefix.length - 1) + "é";
    writeFileSync(join(h, "log", "aaa.jsonl"), `${prefix}${identity}","reflex":"x","hash":"h","session":"s"}\n${verdict("id-after")}`);
    const v = poolVerdicts(h, new Map());
    expect(v.errors).toEqual([]);
    expect(v.identities.has(identity)).toBe(true);
    expect(v.identities.has("id-after")).toBe(true);
  });
});

describe("poolVerdicts: the 4 MiB line bound is per line, never per block (review of #129)", () => {
  test("a valid line just under the bound is accepted with rows after it in the same window", () => {
    const h = home();
    const maxLine = 4 * 1024 * 1024; // must match MAX_VERDICT_LINE in src/loop/log.ts
    const prefix = '{"ts":1,"kind":"prompt","text":"';
    const suffix = '","session":"s"}\n';
    // the line lands one byte under the bound, so its newline reaches the reader in a late
    // chunk with the following rows already in the same pending+chunk block
    const text = "x".repeat(maxLine - prefix.length - suffix.length - 1);
    writeFileSync(join(h, "log", "aaa.jsonl"), `${prefix}${text}${suffix}${verdict("id-after")}${prompt("tail")}`);
    const v = poolVerdicts(h, new Map());
    expect(v.errors).toEqual([]);
    expect([...v.identities]).toEqual(["id-after"]);
  });

  test("a single line beyond the bound still fails closed; earlier verdicts stay visible", () => {
    const h = home();
    const maxLine = 4 * 1024 * 1024; // must match MAX_VERDICT_LINE in src/loop/log.ts
    const prefix = '{"ts":1,"kind":"prompt","text":"';
    const line = `${prefix}${"x".repeat(maxLine - prefix.length)}"}\n`; // one line over the bound
    writeFileSync(join(h, "log", "aaa.jsonl"), verdict("id-first") + line + verdict("id-never"));
    const v = poolVerdicts(h, new Map());
    expect(v.errors).toEqual(["aaa.jsonl: log line exceeds 4194304 bytes"]);
    expect([...v.identities]).toEqual(["id-first"]);
  });
});
