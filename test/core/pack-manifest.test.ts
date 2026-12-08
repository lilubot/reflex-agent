import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { inspectFlow, isFlowFile } from "../../src/core/flow.ts";
import { loadReflexes } from "../../src/core/load.ts";
import { hasCatastrophicAmbiguity } from "../../src/core/nfa.ts";
import {
  compareSemver,
  parsePackManifest,
  parseSemver,
  REFLEX_VERSION,
  satisfiesRange,
  validatePackDependencies,
} from "../../src/core/pack-manifest.ts";
import { parseReflex } from "../../src/core/parse.ts";
import { projectKey } from "../../src/core/project.ts";

const REPO = join(import.meta.dir, "..", "..");
const PACKS_DIR = join(REPO, "packs");
const temps: string[] = [];

function makeSandbox(tag: string): { root: string; home: string } {
  const base = mkdtempSync(join(tmpdir(), `reflex-pm-${tag}-`));
  temps.push(base);
  const root = join(base, "repo");
  const home = join(base, "home");
  mkdirSync(root, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, home };
}

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("SemVer 2.0.0 & range matching", () => {
  test("parseSemver accepts valid SemVer 2.0.0 and rejects malformed strings", () => {
    expect(parseSemver("0.2.0")).toEqual({ major: 0, minor: 2, patch: 0, prerelease: [] });
    expect(parseSemver("1.2.3-alpha.1+build.42")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ["alpha", 1],
      build: ["build", "42"],
    });
    expect(parseSemver("0.0.0-0")).toEqual({ major: 0, minor: 0, patch: 0, prerelease: [0] });

    for (const bad of ["", "0.2", "v0.2.0", "01.2.0", "1.02.0", "1.2.03", "1.2.3-01", "1.2.3-", "1.2.3+", "1.2.3 ", " 1.2.3"]) {
      expect(parseSemver(bad)).toBeUndefined();
    }
  });

  test("compareSemver follows SemVer 2.0.0 precedence and ignores build metadata", () => {
    const cmp = (a: string, b: string) => compareSemver(parseSemver(a)!, parseSemver(b)!);
    expect(cmp("0.2.0", "0.2.0")).toBe(0);
    expect(cmp("1.0.0+build.1", "1.0.0+build.2")).toBe(0);
    expect(cmp("1.0.0-alpha", "1.0.0")).toBe(-1);
    expect(cmp("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(cmp("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBe(-1);
    expect(cmp("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(cmp("1.0.0-2", "1.0.0-10")).toBe(-1);
    expect(cmp("1.2.0", "1.1.9")).toBe(1);
    expect(cmp("2.0.0", "1.99.99")).toBe(1);
  });

  test("satisfiesRange handles caret, tilde, comparators, wildcards, and prereleases", () => {
    expect(satisfiesRange("0.2.0", "*")).toBe(true);
    expect(satisfiesRange("0.2.0", "x")).toBe(true);
    expect(satisfiesRange("0.2.0", "0.2.0")).toBe(true);
    expect(satisfiesRange("0.2.1", "0.2.0")).toBe(false);

    // Caret with 0.x.y and 0.0.z and x.y.z
    expect(satisfiesRange("0.2.0", "^0.2.0")).toBe(true);
    expect(satisfiesRange("0.2.9", "^0.2.0")).toBe(true);
    expect(satisfiesRange("0.3.0", "^0.2.0")).toBe(false);
    expect(satisfiesRange("0.3.0-alpha.1", "^0.2.0")).toBe(false);
    expect(satisfiesRange("0.1.9", "^0.2.0")).toBe(false);

    expect(satisfiesRange("0.0.3", "^0.0.3")).toBe(true);
    expect(satisfiesRange("0.0.4", "^0.0.3")).toBe(false);

    expect(satisfiesRange("1.2.3", "^1.2.3")).toBe(true);
    expect(satisfiesRange("1.9.0", "^1.2.3")).toBe(true);
    expect(satisfiesRange("2.0.0", "^1.2.3")).toBe(false);
    expect(satisfiesRange("2.0.0-alpha", "^1.2.3")).toBe(false);

    // Tilde
    expect(satisfiesRange("0.2.5", "~0.2.1")).toBe(true);
    expect(satisfiesRange("0.3.0", "~0.2.1")).toBe(false);
    expect(satisfiesRange("1.2.9", "~1.2.3")).toBe(true);
    expect(satisfiesRange("1.3.0", "~1.2.3")).toBe(false);

    // Compound comparators and OR
    expect(satisfiesRange("0.2.5", ">=0.2.0 <0.3.0")).toBe(true);
    expect(satisfiesRange("0.3.0", ">=0.2.0 <0.3.0")).toBe(false);
    expect(satisfiesRange("0.3.0", "^0.2.0 || ^0.3.0")).toBe(true);

    // Malformed range returns undefined
    expect(satisfiesRange("0.2.0", "")).toBeUndefined();
    expect(satisfiesRange("0.2.0", "^bad")).toBeUndefined();
    expect(satisfiesRange("0.2.0", ">=0.2.0 ||")).toBeUndefined();
  });
});

describe("parsePackManifest", () => {
  test("parses CRLF + BOM manifest and defaults optional fields", () => {
    const raw = "\uFEFF{\r\n  \"name\": \"my-pack\",\r\n  \"version\": \"0.2.0\"\r\n}\r\n";
    const res = parsePackManifest(raw, "pack.json", "my-pack");
    expect(res).toEqual({
      name: "my-pack",
      version: "0.2.0",
      description: "",
      reflexMin: "0.0.0",
      depends: [],
    });
  });

  test("accepts source-tagged depends (@file:, @github:, @http:, @https:)", () => {
    const raw = JSON.stringify({
      name: "third-party",
      version: "0.2.0",
      reflexMin: "0.2.0",
      depends: [
        "dep-a@file:///tmp/dep-a",
        "dep-b@github:acme/dep-b@v1",
        "dep-c@https://example.com/c.tgz",
        "dep-d@http://127.0.0.1/d",
      ],
    });
    const res = parsePackManifest(raw, "pack.json", "third-party");
    expect("message" in res).toBe(false);
  });

  test("rejects duplicate keys, prototype pollution, unknown keys, control chars, and traversal corpus", () => {
    const bads: [string, string | undefined][] = [
      ['{"name":"a","name":"b","version":"0.2.0"}', "a"],
      ['{"name":"a","version":"0.2.0","__proto__":{}}', "a"],
      ['{"name":"a","version":"0.2.0","constructor":{}}', "a"],
      ['{"name":"a","version":"0.2.0","unknown":true}', "a"],
      ['{"name":"a","version":"0.2.0","description":"hi\\u0007"}', "a"],
      ['{"name":"a","version":"0.2.0","description":"' + "x".repeat(513) + '"}', "a"],
      ['{"name":"a","version":"0.2.0","depends":["b@"]}', "a"],
      ['{"name":"a","version":"0.2.0","depends":["b@https://"]}', "a"],
      ['{"name":"a","version":"0.2.0","depends":["b@http://"]}', "a"],
      ['{"name":"a","version":"0.2.0","depends":["b@file://"]}', "a"],
      ['{"name":"a","version":"0.2.0","depends":["b@file:///"]}', "a"],
      ['{"name":"a","version":"0.2.0","depends":["b@file:"]}', "a"],
      ['{"name":"a","version":"0.2.0","depends":["b@github:"]}', "a"],
      ['{"name":"a","version":"0.2.0","depends":["../escape"]}', "a"],
      ['{"name":"a","version":"0.2.0","corpus":"/etc/passwd"}', "a"],
      ['{"name":"a","version":"0.2.0","corpus":"../escape.jsonl"}', "a"],
      ['{"name":"a","version":"0.2.0","pairsWithSkill":"../bad"}', "a"],
      ['{"name":"wrong","version":"0.2.0"}', "right"],
    ];
    for (const [content, dir] of bads) {
      const res = parsePackManifest(content, "pack.json", dir);
      expect("message" in res, content).toBe(true);
    }
  });
});

describe("loadReflexes pack.json integration & isolation", () => {
  test("pack.json does not alter packFiles .md digests and packManifests is omitted when absent", () => {
    const a = makeSandbox("no-manifest");
    const rule = "---\non: tool\nmatch: command~^hi$\ndo: inject\n---\nHi\n";
    mkdirSync(join(a.home, "packs", "p"), { recursive: true });
    writeFileSync(join(a.home, "packs", "p", "r.md"), rule);
    const loadedA = loadReflexes({ root: a.root, home: a.home, project: { key: projectKey(a.root), root: a.root }, isTrusted: () => true });
    expect(loadedA.packManifests).toBeUndefined();
    expect(loadedA.packFiles?.get("p")).toEqual([`r.md ${createHash("sha256").update(rule, "utf8").digest("hex")}`]);

    const b = makeSandbox("with-manifest");
    mkdirSync(join(b.home, "packs", "p"), { recursive: true });
    writeFileSync(join(b.home, "packs", "p", "r.md"), rule);
    writeFileSync(join(b.home, "packs", "p", "pack.json"), JSON.stringify({ name: "p", version: "0.2.0", reflexMin: "0.2.0", depends: [] }));
    const loadedB = loadReflexes({ root: b.root, home: b.home, project: { key: projectKey(b.root), root: b.root }, isTrusted: () => true });
    expect(loadedB.errors).toEqual([]);
    expect(loadedB.packFiles?.get("p")).toEqual(loadedA.packFiles?.get("p"));
    expect(loadedB.packManifests?.get("p")?.version).toBe("0.2.0");
  });

  test("isolates rules and flows of invalid/unsatisfied packs while keeping valid packs and raw inventory", () => {
    const { root, home } = makeSandbox("isolate");
    mkdirSync(join(home, "packs", "good"), { recursive: true });
    writeFileSync(join(home, "packs", "good", "pack.json"), JSON.stringify({ name: "good", version: "0.2.0", reflexMin: "0.2.0", depends: [] }));
    writeFileSync(join(home, "packs", "good", "ok.md"), "---\non: tool\nmatch: command~^ok$\ndo: inject\n---\nGood\n");

    mkdirSync(join(home, "packs", "bad"), { recursive: true });
    writeFileSync(join(home, "packs", "bad", "pack.json"), JSON.stringify({ name: "bad", version: "0.2.0", reflexMin: "0.2.0", depends: ["missing-dep@^0.2.0"] }));
    writeFileSync(join(home, "packs", "bad", "bad-rule.md"), "---\non: tool\nmatch: command~^bad$\ndo: block\n---\nBad\n");
    writeFileSync(
      join(home, "packs", "bad", "bad-flow.md"),
      "---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\nx: done\n\n## w\nwhen: x=?\nact: command~^t$\nok: => x=done\nGo.\n\n## d\nwhen: x=done\nterminal: done\nDone.\n",
    );

    const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => true });
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]!.message).toContain("pack bad requires missing pack missing-dep");
    expect(loaded.reflexes.map((r) => r.id)).toEqual(["ok"]);
    expect(loaded.flows).toEqual([]);
    expect(loaded.packFiles?.get("bad")).toHaveLength(2);
  });

  test("rejects pack.json exceeding 64 KiB cap", () => {
    const { root, home } = makeSandbox("cap");
    mkdirSync(join(home, "packs", "big"), { recursive: true });
    writeFileSync(
      join(home, "packs", "big", "pack.json"),
      JSON.stringify({ name: "big", version: "0.2.0", description: "a".repeat(70 * 1024), depends: [] }),
    );
    writeFileSync(join(home, "packs", "big", "r.md"), "---\non: tool\nmatch: command~^r$\ndo: inject\n---\nR\n");
    const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => true });
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]!.message).toMatch(/64 KiB|65536|exceeds/i);
    expect(loaded.reflexes).toEqual([]);
    expect(loaded.packFiles).toBeUndefined();
  });

  test("refuses symlinked pack.json and voids raw packFiles inventory", () => {
    const { root, home } = makeSandbox("symlink");
    mkdirSync(join(home, "packs", "sym"), { recursive: true });
    const target = join(home, "outside.json");
    writeFileSync(target, JSON.stringify({ name: "sym", version: "0.2.0", depends: [] }));
    writeFileSync(join(home, "packs", "sym", "r.md"), "---\non: tool\nmatch: command~^r$\ndo: inject\n---\nR\n");
    try {
      symlinkSync(target, join(home, "packs", "sym", "pack.json"));
    } catch {
      return; // Windows unprivileged symlink creation
    }
    const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => true });
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]!.message).toContain("not a regular file");
    expect(loaded.reflexes).toEqual([]);
    expect(loaded.packFiles).toBeUndefined();
  });

  test("validatePackDependencies handles transitive chains and diamond deps without false cycles", () => {
    const mk = (name: string, version: string, depends: string[]) => ({
      manifest: { name, version, description: "", reflexMin: REFLEX_VERSION, depends },
      path: `${name}/pack.json`,
    });
    const manifests = new Map([
      ["root", mk("root", "0.2.0", ["left@^0.2.0", "right@^0.2.0"])],
      ["left", mk("left", "0.2.1", ["base@^0.2.0"])],
      ["right", mk("right", "0.2.2", ["base@>=0.2.0 <0.3.0"])],
      ["base", mk("base", "0.2.0", [])],
    ]);
    const res = validatePackDependencies(manifests, new Set(manifests.keys()), REFLEX_VERSION);
    expect(res.errors).toEqual([]);
    expect(res.invalidPacks.size).toBe(0);
  });

  test("validates and isolates invalid packs even when learned/_harness stops the home budget", () => {
    const { root, home } = makeSandbox("home-stopped-deps");
    mkdirSync(join(home, "packs", "a-broken-dep"), { recursive: true });
    writeFileSync(
      join(home, "packs", "a-broken-dep", "pack.json"),
      JSON.stringify({ name: "a-broken-dep", version: "0.2.0", reflexMin: "99.0.0", depends: ["nonexistent-pack@^9.0.0"] }),
    );
    writeFileSync(join(home, "packs", "a-broken-dep", "broken.md"), "---\non: tool\nmatch: command~^broken$\ndo: block\n---\nBroken\n");

    mkdirSync(join(home, "packs", "b-good"), { recursive: true });
    writeFileSync(join(home, "packs", "b-good", "pack.json"), JSON.stringify({ name: "b-good", version: "0.2.0", reflexMin: "0.2.0", depends: [] }));
    writeFileSync(join(home, "packs", "b-good", "good.md"), "---\non: tool\nmatch: command~^good$\ndo: inject\n---\nGood\n");

    const harnessDir = join(home, "learned", "_harness");
    mkdirSync(harnessDir, { recursive: true });
    const bigBody = "x".repeat(60 * 1024);
    for (let i = 0; i < 72; i++) {
      writeFileSync(
        join(harnessDir, `h${String(i).padStart(3, "0")}.md`),
        `---\non: result\nmatch: text~err${i}\ndo: inject\nonce: session\nstate: shadow\n---\n${bigBody}\n<!-- reflex: learned 2026-11-30 · project=_harness · tool=bash · sig=h${i} -->\n`,
      );
    }

    const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => true });
    expect(loaded.stopped).toContain("home");
    expect(loaded.reflexes.some((r) => r.id === "broken")).toBe(false);
    expect(loaded.reflexes.some((r) => r.id === "good")).toBe(true);
    expect(loaded.errors.some((e) => e.message.includes("requires reflex >= 99.0.0"))).toBe(true);
    expect(loaded.errors.some((e) => e.message.includes("requires missing pack nonexistent-pack"))).toBe(true);
  });

  test("isolates already-loaded pack rules when pack.json trips MAX_TOTAL_BYTES", () => {
    const { root, home } = makeSandbox("midpack-manifest-overflow");
    // Fill most of the 4 MiB home budget with user rules so z-overflow's pack.json crosses 4 MiB.
    const ruleBody = "x".repeat(60 * 1024);
    for (let i = 0; i < 68; i++) {
      writeFileSync(
        join(home, `u${String(i).padStart(2, "0")}.md`),
        `---\non: tool\nmatch: command~^u${i}$\ndo: inject\n---\n${ruleBody}\n`,
      );
    }
    mkdirSync(join(home, "packs", "z-overflow"), { recursive: true });
    writeFileSync(join(home, "packs", "z-overflow", "rz.md"), "---\non: tool\nmatch: command~^rz$\ndo: block\n---\nRZ\n");
    writeFileSync(
      join(home, "packs", "z-overflow", "pack.json"),
      JSON.stringify({ name: "z-overflow", version: "0.2.0", reflexMin: "99.0.0", description: "d".repeat(512), depends: [] }).padEnd(20 * 1024, " "),
    );

    const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => true });
    expect(loaded.stopped).toContain("home");
    expect(loaded.errors.some((e) => /aggregate rule bytes exceed/i.test(e.message))).toBe(true);
    expect(loaded.reflexes.some((r) => r.id === "u00")).toBe(true);
    expect(loaded.reflexes.some((r) => r.id === "rz")).toBe(false);
  });

  test("isolates partially-loaded pack rules when pack .md files trip MAX_TOTAL_BYTES", () => {
    const { root, home } = makeSandbox("midpack-rules-overflow");
    const ruleBody = "x".repeat(60 * 1024);
    for (let i = 0; i < 67; i++) {
      writeFileSync(
        join(home, `u${String(i).padStart(2, "0")}.md`),
        `---\non: tool\nmatch: command~^u${i}$\ndo: inject\n---\n${ruleBody}\n`,
      );
    }
    writeFileSync(
      join(home, "u67.md"),
      `---\non: tool\nmatch: command~^u67$\ndo: inject\n---\n${"x".repeat(50 * 1024)}\n`,
    );
    // ~23 KiB remains: whichever of m1/m2 (15 KiB each) is read first loads, and the second trips 4 MiB.
    mkdirSync(join(home, "packs", "z-half"), { recursive: true });
    for (const id of ["m1", "m2"]) {
      writeFileSync(
        join(home, "packs", "z-half", `${id}.md`),
        `---\non: tool\nmatch: command~^${id}$\ndo: block\n---\n${"y".repeat(15 * 1024)}\n`,
      );
    }
    writeFileSync(
      join(home, "packs", "z-half", "pack.json"),
      JSON.stringify({ name: "z-half", version: "0.2.0", reflexMin: "99.0.0", depends: [] }),
    );

    const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => true });
    expect(loaded.stopped).toContain("home");
    expect(loaded.errors.some((e) => /aggregate rule bytes exceed/i.test(e.message))).toBe(true);
    expect(loaded.reflexes.some((r) => r.scope === "pack")).toBe(false);
  });

  test("transitively isolates packs that depend on invalid or unloaded packs", () => {
    const { root, home } = makeSandbox("transitive-invalid");
    mkdirSync(join(home, "packs", "pack-a"), { recursive: true });
    writeFileSync(join(home, "packs", "pack-a", "pack.json"), JSON.stringify({ name: "pack-a", version: "0.2.0", depends: ["pack-b@^0.2.0"] }));
    writeFileSync(join(home, "packs", "pack-a", "ra.md"), "---\non: tool\nmatch: command~^ra$\ndo: inject\n---\nA\n");

    mkdirSync(join(home, "packs", "pack-b"), { recursive: true });
    writeFileSync(join(home, "packs", "pack-b", "pack.json"), JSON.stringify({ name: "pack-b", version: "0.2.0", depends: ["pack-c@^0.2.0"] }));
    writeFileSync(join(home, "packs", "pack-b", "rb.md"), "---\non: tool\nmatch: command~^rb$\ndo: inject\n---\nB\n");

    mkdirSync(join(home, "packs", "pack-c"), { recursive: true });
    writeFileSync(join(home, "packs", "pack-c", "pack.json"), JSON.stringify({ name: "pack-c", version: "0.2.0", depends: ["missing-d@^0.2.0"] }));
    writeFileSync(join(home, "packs", "pack-c", "rc.md"), "---\non: tool\nmatch: command~^rc$\ndo: inject\n---\nC\n");

    mkdirSync(join(home, "packs", "pack-unver"), { recursive: true });
    writeFileSync(join(home, "packs", "pack-unver", "pack.json"), JSON.stringify({ name: "pack-unver", version: "0.2.0", depends: ["pack-corrupt"] }));
    writeFileSync(join(home, "packs", "pack-unver", "ru.md"), "---\non: tool\nmatch: command~^ru$\ndo: inject\n---\nU\n");

    mkdirSync(join(home, "packs", "pack-corrupt"), { recursive: true });
    writeFileSync(join(home, "packs", "pack-corrupt", "pack.json"), "{bad json");
    writeFileSync(join(home, "packs", "pack-corrupt", "rk.md"), "---\non: tool\nmatch: command~^rk$\ndo: inject\n---\nK\n");

    const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => true });
    expect(loaded.reflexes).toEqual([]);
    expect(loaded.errors.some((e) => e.message.includes("pack pack-c requires missing pack missing-d"))).toBe(true);
    expect(loaded.errors.some((e) => e.message.includes("pack pack-b depends on invalid pack pack-c"))).toBe(true);
    expect(loaded.errors.some((e) => e.message.includes("pack pack-a depends on invalid pack pack-b"))).toBe(true);
    expect(loaded.errors.some((e) => e.message.includes("pack pack-unver depends on invalid pack pack-corrupt"))).toBe(true);
  });

  test("all shipped packs pass loadReflexes and NFA ambiguity checks without exemptions", () => {
    const expectedPackCount = readdirSync(PACKS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
    expect(expectedPackCount).toBeGreaterThanOrEqual(12);
    const { root, home } = makeSandbox("shipped-nfa");
    cpSync(PACKS_DIR, join(home, "packs"), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "pyproject.toml"), "");
    const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
    expect(loaded.errors).toEqual([]);
    expect(loaded.packManifests?.size).toBe(expectedPackCount);

    const checkMatcher = (m: unknown, ctx: string) => {
      if (!m || typeof m !== "object") return;
      const obj = m as { kind?: string; source?: string; matchers?: unknown[] };
      if (obj.kind === "regex" || obj.kind === "args") {
        expect([ctx, hasCatastrophicAmbiguity(obj.source!)]).toEqual([ctx, false]);
      } else if (Array.isArray(obj.matchers)) {
        for (const sub of obj.matchers) checkMatcher(sub, ctx);
      }
    };

    for (const pack of readdirSync(PACKS_DIR).sort()) {
      for (const file of readdirSync(join(PACKS_DIR, pack)).filter((f) => f.endsWith(".md")).sort()) {
        const full = join(PACKS_DIR, pack, file);
        const content = readFileSync(full, "utf8");
        if (isFlowFile(content)) {
          const parsed = inspectFlow(content, full, "pack", true);
          if ("message" in parsed) throw new Error(`${full}: ${parsed.message}`);
          if (parsed.flow.start.event !== "parent") checkMatcher(parsed.flow.start.match, `${pack}/${file} start`);
          checkMatcher(parsed.flow.from, `${pack}/${file} from`);
          for (const step of parsed.flow.steps) {
            checkMatcher(step.act, `${pack}/${file}#${step.name} act`);
            checkMatcher(step.unless, `${pack}/${file}#${step.name} unless`);
          }
        } else {
          const parsed = parseReflex(content, full, "pack");
          if ("message" in parsed) throw new Error(`${full}: ${parsed.message}`);
          checkMatcher(parsed.match, `${pack}/${file} match`);
          checkMatcher(parsed.unless, `${pack}/${file} unless`);
        }
      }
    }
  });
});
