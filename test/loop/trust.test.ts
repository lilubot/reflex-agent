import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTrusted, loadTrust, trustHashes } from "../../src/loop";

const tmpDirs: string[] = [];
const home = (): string => { const h = mkdtempSync(join(tmpdir(), "reflex-trust-")); tmpDirs.push(h); return h; };
afterEach(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); tmpDirs.length = 0; });


describe("trust", () => {
  test("missing trust.json → empty", () => {
    expect(loadTrust(home())).toEqual({ hashes: {} });
  });

  test("corrupt trust.json → empty", () => {
    const h = home();
    writeFileSync(join(h, "trust.json"), "{{{ not json");
    expect(loadTrust(h)).toEqual({ hashes: {} });
  });

  test("non-allow/deny entries are dropped", () => {
    const h = home();
    writeFileSync(join(h, "trust.json"), JSON.stringify({ hashes: { good: "allow", bad: "maybe", also: 7 } }));
    const trust = loadTrust(h);
    expect(trust.hashes).toEqual({ good: "allow" });
    expect(isTrusted(trust, "good")).toBe(true);
    expect(isTrusted(trust, "bad")).toBe(false);
  });

  test("trustHashes writes allow entries atomically and merges existing", () => {
    const h = home();
    writeFileSync(join(h, "trust.json"), JSON.stringify({ hashes: { old: "deny" } }));
    trustHashes(h, ["aaa", "bbb"]);
    const trust = loadTrust(h);
    expect(trust.hashes).toEqual({ old: "deny", aaa: "allow", bbb: "allow" });
    // atomic: no temp file left behind
    expect(readdirSync(h)).toEqual(["trust.json"]);
    trustHashes(h, ["aaa"]); // idempotent
    expect(loadTrust(h).hashes).toEqual({ old: "deny", aaa: "allow", bbb: "allow" });
  });

  test("trustHashes creates home when missing", () => {
    const h = join(home(), "nested");
    trustHashes(h, ["x"]);
    expect(isTrusted(loadTrust(h), "x")).toBe(true);
  });
});

describe("trust lock timeout owner diagnostics", () => {
  const hostile = "9\nforged: injected";
  const cases: [string, string | null, string, string[]][] = [
    ["valid", JSON.stringify({ pid: 4242, startedAt: 1700000000000 }), "owner pid 4242 startedAt 1700000000000", []],
    ["pid-only", JSON.stringify({ pid: 4242 }), "owner pid 4242", ["startedAt"]],
    ["missing", null, "owner.json missing or unreadable", []],
    ["not-json", "{nope", "owner.json malformed", []],
    ["not-object", "[1,2]", "owner.json malformed", []],
    ["string-pid", JSON.stringify({ pid: hostile, startedAt: 1 }), "owner startedAt 1", ["forged", "injected"]],
    ["bool-pid", JSON.stringify({ pid: true }), "owner.json malformed", ["true"]],
    ["negative-pid", JSON.stringify({ pid: -5, startedAt: 7 }), "owner startedAt 7", ["-5"]],
    ["fractional-pid", JSON.stringify({ pid: 1.5 }), "owner.json malformed", ["1.5"]],
    ["huge-pid", '{"pid":1e30}', "owner.json malformed", ["1e+30", "1e30"]],
    ["string-start", JSON.stringify({ pid: 4242, startedAt: hostile }), "owner pid 4242", ["forged", "injected"]],
    ["negative-start", JSON.stringify({ pid: 4242, startedAt: -1 }), "owner pid 4242", ["startedAt"]],
  ];
  test.each(cases)("%s", (_name, owner, expected, absent) => {
    const h = home();
    const lock = join(h, "trust.lock");
    mkdirSync(lock);
    if (owner !== null) writeFileSync(join(lock, "owner.json"), owner);
    let clock = 1_000_000;
    const spy = spyOn(Date, "now").mockImplementation(() => (clock += 250)); // deterministic 2s deadline
    let message = "";
    try { trustHashes(h, ["e".repeat(64)]); } catch (e) { message = (e as Error).message; } finally { spy.mockRestore(); }
    expect(message).toContain("trust.lock held");
    expect(message).toContain(expected);
    const owned = message.replace(lock, ""); // the random mkdtemp suffix in the lock path must not trip owner-field checks
    for (const text of absent) expect(owned).not.toContain(text);
    expect(message).not.toContain("\n");
    expect(existsSync(lock)).toBe(true); // never stolen
    if (owner !== null) expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe(owner);
  });
});

describe("trust lock owner bytes and fractional metadata", () => {
  const cases: [string, Buffer, string, string[]][] = [
    ["invalid-utf8", Buffer.from([...Buffer.from('{"pid":4242,"startedAt":'), 0xff, 0xfe, 0x7d]), "owner.json malformed", ["4242"]],
    ["invalid-utf8-prefix", Buffer.from([0xc3, 0x28]), "owner.json malformed", []],
    ["fractional-start", Buffer.from('{"pid":4242,"startedAt":1.5}'), "owner pid 4242", ["1.5", "startedAt"]],
  ];
  test.each(cases)("%s", (_name, owner, expected, absent) => {
    const h = home();
    const lock = join(h, "trust.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), owner);
    let clock = 1_000_000;
    const spy = spyOn(Date, "now").mockImplementation(() => (clock += 250));
    let message = "";
    try { trustHashes(h, ["e".repeat(64)]); } catch (e) { message = (e as Error).message; } finally { spy.mockRestore(); }
    expect(message).toContain("trust.lock held");
    expect(message).toContain(expected);
    const owned = message.replace(lock, ""); // the random mkdtemp suffix in the lock path must not trip owner-field checks
    for (const text of absent) expect(owned).not.toContain(text);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(join(lock, "owner.json")).equals(owner)).toBe(true);
  });
});
