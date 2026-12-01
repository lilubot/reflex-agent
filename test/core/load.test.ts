import * as realFs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { loadReflexes } from "../../src/core/load.ts";
import type { LoadResult } from "../../src/core/load.ts";
import { projectKey } from "../../src/core/project.ts";
import type { Project, Reflex } from "../../src/types.ts";

let canLink = false;
try {
  const probe = mkdtempSync(join(tmpdir(), "reflex-capload-"));
  symlinkSync(probe, `${probe}-link`, process.platform === "win32" ? "junction" : "dir");
  canLink = true;
  rmSync(`${probe}-link`);
  rmSync(probe, { recursive: true, force: true });
} catch {
  // no privilege for directory links: linked-path tests skip
}
let canLinkFile = false; // file symlink: POSIX always; Windows needs developer mode
try {
  const probe = mkdtempSync(join(tmpdir(), "reflex-capfile-"));
  const file = join(probe, "f");
  writeFileSync(file, "x");
  symlinkSync(file, `${file}-link`);
  canLinkFile = true;
  rmSync(probe, { recursive: true, force: true });
} catch {
  // file symlinks unavailable here: the non-regular-file test skips
}
const tmpDirs: string[] = [];

const makeDirs = () => {
  const root = mkdtempSync(join(tmpdir(), "reflex-root-"));
  const home = mkdtempSync(join(tmpdir(), "reflex-home-"));
  tmpDirs.push(root, home);
  return { root, home };
};

afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  tmpDirs.length = 0;
});

const write = (dir: string, name: string, content: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), content, "utf-8");
};

const rf = (over: { on?: string; match?: string; do?: string; state?: string; when?: string; body?: string } = {}) =>
  `---\non: ${over.on ?? "tool"}\nmatch: ${over.match ?? "x"}\ndo: ${over.do ?? "inject"}${over.state ? `\nstate: ${over.state}` : ""
  }${over.when ? `\nwhen: ${over.when}` : ""}\n---\n${over.body ?? "body"}`;

const project = (root: string, remote?: string): Project => ({ key: projectKey(root, remote), root, remote });

describe("loadReflexes", () => {
  test("scope order project < user < pack, then id across dirs", () => {
    const { root, home } = makeDirs();
    write(join(root, ".reflex"), "z.md", rf());
    write(join(home, "learned", project(root).key), "a.md", rf()); // learned files default to <home>/learned/<key>
    write(home, "a.md", rf());
    write(join(home, "packs", "p1"), "c.md", rf());

    const { reflexes } = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(reflexes.map((r: Reflex) => `${r.scope}:${r.id}`)).toEqual(["project:a", "project:z", "user:a", "pack:c"]);
  });

  test("explicit learnedDir (learnedInRepo) loads as project scope from the repo", () => {
    const { root, home } = makeDirs();
    write(join(root, ".reflex", "learned"), "a.md", rf());
    const { reflexes } = loadReflexes({
      root,
      home,
      project: project(root),
      learnedDir: join(root, ".reflex", "learned"),
      isTrusted: () => true,
    });
    expect(reflexes.map((r: Reflex) => `${r.scope}:${r.id}`)).toEqual(["project:a"]);
  });

  test("untrusted project file is excluded and reported, trusted loads", () => {
    const { root, home } = makeDirs();
    write(join(root, ".reflex"), "good.md", rf());
    write(join(root, ".reflex"), "bad.md", rf({ body: "untrusted one" }));

    // discover hashes first, then trust only good.md's hash
    const hashes = new Map(loadReflexes({ root, home, project: project(root), isTrusted: () => true }).reflexes.map((r) => [r.id, r.hash]));
    const { reflexes, untrusted } = loadReflexes({
      root,
      home,
      project: project(root),
      isTrusted: (h) => h === hashes.get("good"),
    });
    expect(reflexes.map((r) => r.id)).toEqual(["good"]);
    expect(untrusted.map((r) => r.id)).toEqual(["bad"]);
    expect(untrusted[0]?.hash).toBe(hashes.get("bad"));
  });

  test("when: has: checks repo root; remote~ tests the remote", () => {
    const { root, home } = makeDirs();
    writeFileSync(join(root, "pnpm-lock.yaml"), "", "utf-8");
    write(home, "has-yes.md", rf({ when: "has:pnpm-lock.yaml" }));
    write(home, "has-no.md", rf({ when: "has:nope.txt" }));
    write(home, "remote-yes.md", rf({ when: "remote~github\\.com/example-org" }));
    write(home, "remote-no.md", rf({ when: "remote~gitlab\\.com" }));
    write(home, "remote-loose.md", rf({ when: "remote~github" })); // loose clause, still matches the github remote
    write(home, "has-failed.md", rf({ on: "result", when: "has:pnpm-lock.yaml, failed" })); // failed is per signal: loads

    const withRemote = loadReflexes({
      root,
      home,
      project: project(root, "https://github.com/example-org/example-repo.git"),
      isTrusted: () => true,
    });
    expect(withRemote.reflexes.map((r) => r.id)).toEqual(["has-failed", "has-yes", "remote-loose", "remote-yes"]);

    // no remote on the project → remote~ clauses test against "" and fail
    const noRemote = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(noRemote.reflexes.map((r) => r.id)).toEqual(["has-failed", "has-yes"]);
  });
  test("when: is ignored for project scope", () => {
    const { root, home } = makeDirs();
    write(join(root, ".reflex"), "proj.md", rf({ when: "has:does-not-exist" }));

    const { reflexes } = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(reflexes.map((r) => r.id)).toEqual(["proj"]);
  });

  test("pack inventories include Python and Node rules before when filtering, including entirely inactive packs", () => {
    const { root, home } = makeDirs();
    const nodeRoot = join(root, "node");
    mkdirSync(nodeRoot);
    writeFileSync(join(root, "pyproject.toml"), "");
    writeFileSync(join(nodeRoot, "package.json"), "{}");
    const python = rf({ when: "has:pyproject.toml", body: "Use uv." });
    const node = rf({ when: "has:package.json", body: "Use pnpm." });
    const inactive = rf({ when: "has:missing-project-file", body: "Not applicable." });
    write(join(home, "packs", "mixed"), "python.md", python);
    write(join(home, "packs", "mixed"), "node.md", node);
    write(join(home, "packs", "inactive"), "disabled.md", inactive);
    const hash = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");
    const expected = new Map([
      ["inactive", [`disabled.md ${hash(inactive)}`]],
      ["mixed", [`node.md ${hash(node)}`, `python.md ${hash(python)}`]],
    ]);
    const fromPython = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    const fromNode = loadReflexes({ root: nodeRoot, home, project: project(nodeRoot), isTrusted: () => true });
    expect(fromPython.reflexes.map((r) => r.id)).toEqual(["python"]);
    expect(fromNode.reflexes.map((r) => r.id)).toEqual(["node"]);
    for (const loaded of [fromPython, fromNode]) {
      expect(loaded.packFiles?.size).toBe(expected.size);
      for (const [name, files] of expected) expect(loaded.packFiles?.get(name)?.sort()).toEqual(files);
    }
  });

  test("missing dirs are fine; non-md files ignored; bad files land in errors", () => {
    const { root, home } = makeDirs();
    write(join(root, ".reflex"), "broken.md", "---\nno fences here\n");
    write(join(root, ".reflex"), "notes.txt", "ignore me");
    write(join(home, "packs"), "stray.md", rf()); // file inside packs/, not a pack dir

    const { reflexes, errors, untrusted } = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(reflexes).toEqual([]);
    expect(untrusted).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.path).toBe(join(root, ".reflex", "broken.md"));
    expect(errors[0]?.message).toContain("fence");

    // fully empty tree
    const empty = makeDirs();
    expect(loadReflexes({ root: empty.root, home: empty.home, project: project(empty.root), isTrusted: () => true })).toEqual({
      reflexes: [],
      errors: [],
      untrusted: [],
      flows: [],
      untrustedFlows: [],
      packFiles: new Map(),
      stopped: [],
    });
  });

  test("an empty pack retains an empty raw inventory", () => {
    const { root, home } = makeDirs();
    mkdirSync(join(home, "packs", "empty"), { recursive: true });
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(loaded.packFiles?.get("empty")).toEqual([]);
    expect(loaded.errors).toEqual([]);
  });
});

describe("loadReflexes — pre-trust resource bounds (audit S3)", () => {
  const RULE_BYTES = 64 * 1024;
  const sized = (bytes: number): string => rf({ body: "x".repeat(bytes) }); // body only, frontmatter on top

  test("a rule larger than 64 KiB is rejected unread-past-cap, with a visible error", () => {
    const { root, home } = makeDirs();
    write(join(root, ".reflex"), "huge.md", sized(RULE_BYTES));
    const { reflexes, errors } = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(reflexes).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.path).toContain("huge.md");
    expect(errors[0]?.message).toMatch(/64 KiB|65536|exceeds/i);
  });

  test("a valid small rule still loads alongside a rejected giant", () => {
    const { root, home } = makeDirs();
    write(join(root, ".reflex"), "huge.md", sized(RULE_BYTES + 100));
    write(join(root, ".reflex"), "small.md", rf({ body: "fine" }));
    const { reflexes, errors } = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(reflexes.map((r) => r.id)).toEqual(["small"]);
    expect(errors).toHaveLength(1);
  });

  test("a parse-invalid bounded pack rule remains in raw inventory", () => {
    const { root, home } = makeDirs();
    const invalid = "---\nnot a reflex\n";
    const valid = rf();
    write(join(home, "packs", "broken"), "valid.md", valid);
    write(join(home, "packs", "broken"), "invalid.md", invalid);
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(loaded.reflexes.map((r) => r.id)).toEqual(["valid"]);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.packFiles?.get("broken")?.sort()).toEqual([
      `invalid.md ${createHash("sha256").update(invalid, "utf8").digest("hex")}`,
      `valid.md ${createHash("sha256").update(valid, "utf8").digest("hex")}`,
    ]);
  });

  test("an oversized pack rule suppresses the entire raw inventory", () => {
    const { root, home } = makeDirs();
    write(join(home, "packs", "complete"), "other.md", rf());
    write(join(home, "packs", "broken"), "valid.md", rf());
    write(join(home, "packs", "broken"), "invalid.md", sized(RULE_BYTES + 100));
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(loaded.reflexes.map((r) => r.id)).toEqual(["other", "valid"]);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.packFiles).toBeUndefined();
  });

  test("aggregate-byte exhaustion within a pack suppresses raw inventory", () => {
    const { root, home } = makeDirs();
    for (let i = 0; i < 70; i++) write(join(home, "packs", "large"), `big${i}.md`, sized(60 * 1024));
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(loaded.errors.some((e) => /aggregate/i.test(e.message))).toBe(true);
    expect(loaded.packFiles).toBeUndefined();
  }, 30_000);

  test("entry-budget exhaustion within a pack suppresses raw inventory", () => {
    const { root, home } = makeDirs();
    write(join(home, "packs", "large"), "valid.md", rf());
    for (let i = 0; i < 1_100; i++) write(join(home, "packs", "large"), `noise${i}.txt`, "");
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(loaded.errors.some((e) => /entr(y|ies)/i.test(e.message))).toBe(true);
    expect(loaded.packFiles).toBeUndefined();
  }, 30_000); // 1,100 real file writes plus cleanup on Windows; this asserts a count cap, not latency.

  // A directory removed mid-scan (Bun readSync can throw ENOENT after entries were read)
  // must not leave a partial pack inventory behind, while a first-read ENOENT stays silent.
  const poisonedPackDir = (packDir: string, firstReadThrows: boolean) => {
    const originals = { ...realFs };
    const wrapped = {
      ...originals,
      opendirSync: ((...args: Parameters<typeof originals.opendirSync>) => {
        const dh = originals.opendirSync(...args);
        if (resolve(String(args[0])) !== resolve(packDir)) return dh;
        let reads = 0;
        return {
          readSync: () => {
            if (firstReadThrows || reads++ > 0) {
              const err = new Error("ENOENT: no such file or directory, scandir") as NodeJS.ErrnoException;
              err.code = "ENOENT";
              throw err;
            }
            return dh.readSync();
          },
          closeSync: () => dh.closeSync(),
        } as unknown as ReturnType<typeof originals.opendirSync>;
      }) as typeof originals.opendirSync,
    };
    return { originals, wrapped };
  };

  test("a pack directory scan hitting ENOENT after entries were read invalidates the inventory", async () => {
    const { root, home } = makeDirs();
    write(join(home, "packs", "partial"), "valid.md", rf());
    const { originals, wrapped } = poisonedPackDir(join(home, "packs", "partial"), false);
    mock.module("node:fs", () => ({ ...wrapped, default: wrapped }));
    let loaded: LoadResult;
    try {
      // Import after mocking: a static import cannot isolate this directory-I/O boundary.
      const fresh = await import(`${new URL("../../src/core/load.ts", import.meta.url).href}?mid-scan-enoent`);
      loaded = fresh.loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    } finally {
      mock.module("node:fs", () => ({ ...originals, default: originals }));
    }
    expect(loaded.errors.some((e) => /directory scan failed/i.test(e.message))).toBe(true);
    expect(loaded.packFiles).toBeUndefined();
  });

  test("a pack directory failing ENOENT on its first read stays silent and keeps the inventory", async () => {
    const { root, home } = makeDirs();
    write(join(home, "packs", "gone"), "valid.md", rf());
    const { originals, wrapped } = poisonedPackDir(join(home, "packs", "gone"), true);
    mock.module("node:fs", () => ({ ...wrapped, default: wrapped }));
    let loaded: LoadResult;
    try {
      const fresh = await import(`${new URL("../../src/core/load.ts", import.meta.url).href}?first-read-enoent`);
      loaded = fresh.loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    } finally {
      mock.module("node:fs", () => ({ ...originals, default: originals }));
    }
    expect(loaded.errors.some((e) => /directory scan failed/i.test(e.message))).toBe(false);
    expect(loaded.packFiles).toBeDefined();
  });

  test("aggregate rule bytes over 4 MiB stop the load loudly", () => {
    const { root, home } = makeDirs();
    const chunk = 60 * 1024; // 70 files × 60 KiB > 4 MiB; each file stays under the per-rule cap
    for (let i = 0; i < 70; i++) write(join(root, ".reflex"), `big${i}.md`, sized(chunk));
    const { errors } = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(errors.some((e) => /aggregate|total/i.test(e.message))).toBe(true);
  });

  test("more than 1024 directory entries in one reload reports the cap", () => {
    const { root, home } = makeDirs();
    for (let i = 0; i < 1100; i++) write(join(root, ".reflex"), `f${String(i).padStart(5, "0")}.md`, rf());
    const { errors } = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(errors.some((e) => /entr(y|ies)/i.test(e.message))).toBe(true);
  }, 30_000); // 1,100 real file writes plus bounded reads and cleanup can exceed Bun's 5s default.

  test.skipIf(!canLinkFile)("a symlinked rule file is rejected as non-regular", () => {
    const { root, home } = makeDirs();
    const real = join(home, "real.md");
    writeFileSync(real, rf());
    mkdirSync(join(root, ".reflex"), { recursive: true }); // no pre-existing file: POSIX symlinks do not overwrite
    symlinkSync(real, join(root, ".reflex", "linked.md"));
    const { errors } = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(errors.some((e) => e.path.endsWith("linked.md") && /regular/i.test(e.message))).toBe(true);
  });

  test.skipIf(!canLink)("a linked project rule directory is rejected at load", () => {
    const { root, home } = makeDirs();
    const target = mkdtempSync(join(tmpdir(), "reflex-linkdir-"));
    tmpDirs.push(target);
    mkdirSync(join(root, ".reflex"), { recursive: true });
    symlinkSync(target, join(root, ".reflex", "learned"), process.platform === "win32" ? "junction" : "dir");
    const { errors, reflexes } = loadReflexes({ root, home, project: project(root), learnedDir: join(root, ".reflex", "learned"), isTrusted: () => true });
    expect(reflexes.filter((r) => r.id === "r")).toEqual([]);
    expect(errors.some((e) => /linked/i.test(e.message))).toBe(true);
  });

  test.skipIf(!canLink)("a linked `.reflex` is refused with its descendants; an explicit in-repo learned dir never loads through the link (F1)", () => {
    const { root, home } = makeDirs();
    const target = mkdtempSync(join(tmpdir(), "reflex-linkroot-"));
    tmpDirs.push(target);
    write(target, "direct.md", rf({ body: "EXTERNAL-DIRECT" }));
    write(join(target, "learned"), "evil.md", rf({ body: "EXTERNAL" }));
    symlinkSync(target, join(root, ".reflex"), process.platform === "win32" ? "junction" : "dir");
    write(home, "mine.md", rf({ body: "user rule" })); // the owner's own rules still load
    const { errors, reflexes } = loadReflexes({
      root,
      home,
      project: project(root),
      learnedDir: join(root, ".reflex", "learned"),
      isTrusted: () => true,
    });
    expect(reflexes.map((r: Reflex) => r.body)).toEqual(["user rule"]); // nothing from the link target, direct or learned/
    expect(errors.filter((e) => /linked/i.test(e.message))).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  test("project-domain byte exhaustion stops the repo and learned dirs only; user and pack guards still load (F2, #17)", () => {
    const { root, home } = makeDirs();
    const chunk = 60 * 1024; // 70 files × 60 KiB > 4 MiB; each file stays under the per-rule cap
    for (let i = 0; i < 70; i++) write(join(root, ".reflex"), `big${i}.md`, sized(chunk));
    write(join(root, ".reflex", "learned"), "later.md", rf({ body: "LEARNED-LATER" }));
    write(home, "user-later.md", rf({ body: "USER-LATER" }));
    write(join(home, "packs", "guard"), "block.md", rf({ do: "block", body: "PACK-GUARD" }));
    const { errors, reflexes, packFiles, stopped } = loadReflexes({
      root,
      home,
      project: project(root),
      learnedDir: join(root, ".reflex", "learned"),
      isTrusted: () => true,
    });
    expect(errors.filter((e) => /aggregate/i.test(e.message))).toHaveLength(1);
    expect(stopped).toEqual(["project"]);
    expect(reflexes.some((r: Reflex) => r.body === "LEARNED-LATER")).toBe(false); // same domain: never read
    expect(reflexes.filter((r: Reflex) => r.body === "USER-LATER" || r.body === "PACK-GUARD")).toHaveLength(2);
    expect(packFiles?.get("guard")).toHaveLength(1); // the home-domain scan was complete
  });

  test("an untrusted repo flooding .reflex with non-rule entries cannot unload owner guards (#17)", () => {
    const { root, home } = makeDirs();
    write(join(home, "packs", "git-safety"), "block-force.md", rf({ match: "command~git\\s+push", do: "block" }));
    write(home, "user-guard.md", rf({ match: "command~rm", do: "ask" }));
    for (let i = 0; i < 1_100; i++) write(join(root, ".reflex"), `junk${i}.txt`, "");
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => false });
    expect(loaded.stopped).toEqual(["project"]);
    expect(loaded.errors.some((e) => /entry limit/.test(e.message))).toBe(true);
    expect(loaded.reflexes.map((r) => `${r.scope}:${r.id}:${r.do}`)).toEqual(["user:user-guard:ask", "pack:block-force:block"]);
    expect(loaded.packFiles?.get("git-safety")).toHaveLength(1);
  }, 30_000);

  test("home-domain exhaustion still stops the home domain and voids pack inventory", () => {
    const { root, home } = makeDirs();
    write(join(root, ".reflex"), "proj.md", rf({ body: "PROJECT" }));
    for (let i = 0; i < 1_100; i++) write(home, `noise${i}.txt`, "");
    write(join(home, "packs", "p"), "a.md", rf());
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(loaded.stopped).toEqual(["home"]);
    expect(loaded.reflexes.map((r) => r.body)).toEqual(["PROJECT"]);
    expect(loaded.packFiles).toBeUndefined();
  }, 30_000);

  test("deployed inventory hashes raw bytes even for invalid or inapplicable rules", () => {
    const { root, home } = makeDirs();
    const pack = join(home, "packs", "raw");
    write(pack, "gated.md", rf({ when: "has:absent" }));
    const invalid = Buffer.from([0xff, 0xfe, 0x0a]);
    writeFileSync(join(pack, "invalid.md"), invalid);
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(loaded.reflexes).toEqual([]);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.packFiles?.get("raw")?.sort()).toEqual([
      `gated.md ${createHash("sha256").update(rf({ when: "has:absent" })).digest("hex")}`,
      `invalid.md ${createHash("sha256").update(invalid).digest("hex")}`,
    ]);
  });

  test("aggregate budget counts raw bytes rather than UTF-8 replacement bytes", () => {
    const { root, home } = makeDirs();
    const pack = join(home, "packs", "raw");
    mkdirSync(pack, { recursive: true });
    const invalid = Buffer.alloc(60 * 1024, 0xff);
    for (let i = 0; i < 24; i++) writeFileSync(join(pack, `invalid${i}.md`), invalid);
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(loaded.errors).toHaveLength(24); // parse errors only; raw bytes remain below 4 MiB
    expect(loaded.errors.some((e) => /aggregate/i.test(e.message))).toBe(false);
    expect(loaded.packFiles?.get("raw")).toHaveLength(24);
  }, 30_000);

  test.skipIf(!canLinkFile)("a linked pack rule refuses inventory without following the link", () => {
    const { root, home } = makeDirs();
    const pack = join(home, "packs", "linked");
    write(pack, "safe.md", rf({ when: "has:absent" }));
    const real = join(root, "external.md");
    writeFileSync(real, rf({ body: "EXTERNAL" }));
    symlinkSync(real, join(pack, "linked.md"));
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(loaded.reflexes).toEqual([]);
    expect(loaded.errors.some((e) => e.path.endsWith("linked.md") && /regular/.test(e.message))).toBe(true);
    expect(loaded.packFiles).toBeUndefined();
  });
});

describe("projectKey", () => {
  test("12 hex chars, normalizes case, trailing .git, backslashes; prefers remote", () => {
    expect(projectKey("C:\\Repos\\Hook-Manager\\")).toMatch(/^[0-9a-f]{12}$/);
    expect(projectKey("C:\\Repos\\X\\", "https://github.com/Example-Org/Example-Repo.git")).toBe(
      projectKey("D:/other", "https://github.com/example-org/example-repo"),
    );
    expect(projectKey("C:\\a\\b")).toBe(projectKey("c:/a/b/"));
    expect(projectKey("/same/root")).not.toBe(projectKey("/other/root"));
  });
});

describe("loadReflexes — rejected oversize reads count against the aggregate budget", () => {
  test("many oversize files exhaust the project domain budget: the separately scanned learned dir is never read and the domain is stopped", () => {
    const { root, home } = makeDirs();
    const learnedDir = join(root, ".reflex", "learned");
    for (let i = 0; i < 80; i++) write(join(root, ".reflex"), `over${i}.md`, "x".repeat(64 * 1024 + 1)); // each rejected after 64 KiB + 1 bytes read
    write(learnedDir, "later.md", rf({ body: "LATER" })); // scanned after .reflex regardless of directory iteration order
    write(home, "user-later.md", rf({ body: "USER" })); // other trust domain keeps loading
    const { errors, reflexes, stopped } = loadReflexes({ root, home, project: project(root), learnedDir, isTrusted: () => true });
    expect(errors.filter((e) => /aggregate/i.test(e.message))).toHaveLength(1);
    expect(stopped).toEqual(["project"]);
    expect(reflexes.some((r: Reflex) => r.body === "LATER")).toBe(false);
    expect(reflexes.some((r: Reflex) => r.body === "USER")).toBe(true);
  });

  test("control: a learned-dir rule loads when the project domain is within budget", () => {
    const { root, home } = makeDirs();
    const learnedDir = join(root, ".reflex", "learned");
    write(join(root, ".reflex"), "ok.md", rf());
    write(learnedDir, "later.md", rf({ body: "LATER" }));
    const { reflexes, stopped } = loadReflexes({ root, home, project: project(root), learnedDir, isTrusted: () => true });
    expect(stopped).toEqual([]);
    expect(reflexes.some((r: Reflex) => r.body === "LATER")).toBe(true);
  });
});

describe("loadReflexes — remaining aggregate read allowance", () => {
  test("near the project cap, the next read consumes only the remaining bytes plus one sentinel", async () => {
    const { root, home } = makeDirs();
    const ruleBytes = 64 * 1024;
    const domainBytes = 4 * 1024 * 1024;
    const remaining = 97;
    const projectDir = join(root, ".reflex");
    const learnedDir = join(projectDir, "learned");
    // All prefix files precede the separate learned-directory scan, independent of entry order.
    for (let i = 0; i < 63; i++) write(projectDir, `prefix${i}.md`, rf().padEnd(ruleBytes, " "));
    write(projectDir, "near-cap.md", rf().padEnd(ruleBytes - remaining, " "));
    write(learnedDir, "overflow.md", rf({ body: "MUST-NOT-LOAD" }).padEnd(ruleBytes, " "));
    write(home, "user-guard.md", rf({ body: "USER-GUARD" }));
    const target = resolve(learnedDir, "overflow.md");
    const originals = { ...realFs };
    const paths = new Map<number, string>();
    let prefixRead = 0;
    let targetRead = 0;
    const targetRequests: number[] = [];
    const wrapped = {
      ...originals,
      openSync: (...args: Parameters<typeof originals.openSync>): number => {
        const fd = originals.openSync(...args);
        if (typeof args[0] === "string") paths.set(fd, resolve(args[0]));
        return fd;
      },
      readSync: (fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null): number => {
        const path = paths.get(fd);
        if (path === target) targetRequests.push(length);
        const n = originals.readSync(fd, buffer, offset, length, position);
        if (path === target) targetRead += n;
        else if (path !== undefined && dirname(path) === resolve(projectDir)) prefixRead += n;
        return n;
      },
    };
    mock.module("node:fs", () => ({ ...wrapped, default: wrapped }));
    let loaded: LoadResult;
    try {
      // Import after mocking: a static import cannot isolate this descriptor-I/O boundary.
      const fresh = await import(`${new URL("../../src/core/load.ts", import.meta.url).href}?near-aggregate-budget`);
      loaded = fresh.loadReflexes({ root, home, project: project(root), learnedDir, isTrusted: () => true });
    } finally {
      mock.module("node:fs", () => ({ ...originals, default: originals }));
    }
    // Positive byte counts ensure that a non-intercepting seam cannot pass silently.
    expect(prefixRead).toBe(domainBytes - remaining);
    expect(targetRequests.length).toBeGreaterThan(0);
    expect(targetRead).toBeGreaterThan(0);
    expect(targetRead).toBe(remaining + 1);
    expect(Math.max(...targetRequests)).toBeLessThanOrEqual(remaining + 1);
    expect(prefixRead + targetRead).toBe(domainBytes + 1);
    expect(loaded.errors.filter((e) => /aggregate/i.test(e.message))).toHaveLength(1);
    expect(loaded.stopped).toEqual(["project"]);
    expect(loaded.reflexes.some((r) => r.body === "MUST-NOT-LOAD")).toBe(false);
    expect(loaded.reflexes.some((r) => r.body === "USER-GUARD")).toBe(true);
  });
});

describe("loadReflexes — when: remote~ normalization (SPEC §3)", () => {
  const fl = (when: string) =>
    `---\nflow: 1\nstart: prompt text~^go$\nwhen: ${when}\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^ok$\nok: => x=yes\nWork.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n`;

  test("normalizes trailing .git (case-insensitive), trailing slashes, and backslashes for both rules and flows", () => {
    const { root, home } = makeDirs();
    write(home, "rule-github.md", rf({ when: "remote~github\\.com/acme/repo$" }));
    write(home, "rule-win.md", rf({ when: "remote~repos/acme$" }));
    write(home, "rule-no-git-suffix.md", rf({ when: "remote~\\.git$" }));
    write(home, "rule-raw-backslash.md", rf({ when: "remote~repos\\\\acme" }));
    write(join(home, "packs", "p"), "flow-github.md", fl("remote~github\\.com/acme/repo$"));
    write(join(home, "packs", "p"), "flow-win.md", fl("remote~repos/acme$"));

    const ghLoaded = loadReflexes({
      root,
      home,
      project: project(root, "https://github.com/acme/repo.git"),
      isTrusted: () => true,
    });
    expect(ghLoaded.errors).toEqual([]);
    expect(ghLoaded.reflexes.map((r) => r.id)).toEqual(["rule-github"]);
    expect(ghLoaded.flows.map((f) => f.id)).toEqual(["flow-github"]);

    const ghSlashCase = loadReflexes({
      root,
      home,
      project: project(root, "  https://github.com/acme/repo.GIT/  "),
      isTrusted: () => true,
    });
    expect(ghSlashCase.reflexes.map((r) => r.id)).toEqual(["rule-github"]);
    expect(ghSlashCase.flows.map((f) => f.id)).toEqual(["flow-github"]);

    const winLoaded = loadReflexes({
      root,
      home,
      project: project(root, "C:\\repos\\acme.git"),
      isTrusted: () => true,
    });
    expect(winLoaded.errors).toEqual([]);
    expect(winLoaded.reflexes.map((r) => r.id)).toEqual(["rule-win"]);
    expect(winLoaded.flows.map((f) => f.id)).toEqual(["flow-win"]);
  });

  test("when: kind:, model~, env: rules and flows load without load-time filtering across scopes", () => {
    const { root, home } = makeDirs();
    write(join(root, ".reflex"), "proj.md", rf({ when: "kind:coder, env:prod" }));
    write(home, "user.md", rf({ when: "model~sonnet" }));
    write(join(home, "packs", "p"), "pflow.md", fl("kind:deployer"));
    const loaded = loadReflexes({ root, home, project: project(root), isTrusted: () => true });
    expect(loaded.errors).toEqual([]);
    expect(loaded.reflexes.map((r) => r.id)).toEqual(["proj", "user"]);
    expect(loaded.flows.map((f) => f.id)).toEqual(["pflow"]);
  });
});
