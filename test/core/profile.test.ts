import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { activeProfileFor, filterFlowsByProfile, filterReflexesByProfile, loadProfiles, packNameOf, parseProfiles } from "../../src/core/profile.ts";
import { loadReflexes } from "../../src/core/load.ts";
import { sha256 } from "../../src/core/project.ts";

const temps: string[] = [];
const tempDir = (tag: string) => {
 const d = mkdtempSync(join(tmpdir(), `reflex-profile-${tag}-`));
 temps.push(d);
 return d;
};
afterEach(() => {
 for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("parseProfiles", () => {
 test("parses valid 3-role team with write: none, tilde/abs roots, empty packs/flows, CRLF & BOM", () => {
  const home = "/home/alice";
  const raw = "\uFEFF" + JSON.stringify({
   kinds: {
    researcher: { write: "none", packs: ["git-safety"], flows: ["pack/citation-check"] },
    coder: { write: ["~/proj/src", "/var/work/"], packs: ["tdd-rail", "verify-latch"], flows: [] },
    deployer: { packs: [], flows: ["pack/ship-director"] },
   },
  }).replace(/\n/g, "\r\n");
  const res = parseProfiles(raw, "/home/alice/.reflex/profiles.json", home, posix);
  expect("message" in res).toBe(false);
  if ("message" in res) throw new Error(res.message);
  expect(res.kinds.researcher).toEqual({
   write: { roots: [] },
   packs: ["git-safety"],
   flows: ["pack/citation-check"],
  });
  expect(res.kinds.coder).toEqual({
   write: { roots: ["/home/alice/proj/src", "/var/work"] },
   packs: ["tdd-rail", "verify-latch"],
   flows: [],
  });
  expect(res.kinds.deployer).toEqual({
   packs: [],
   flows: ["pack/ship-director"],
  });
 });

 test("supports Win32 drive roots and rejects bare drive roots or device namespaces", () => {
  const ok = parseProfiles(
   JSON.stringify({ kinds: { coder: { write: ["~/src", "D:\\Repo\\Src\\"] } } }),
   "C:\\home\\profiles.json",
   "C:\\home",
   win32,
  );
  expect("message" in ok).toBe(false);
  if ("message" in ok) throw new Error(ok.message);
  expect(ok.kinds.coder?.write).toEqual({ roots: ["c:/home/src", "d:/repo/src"] });

  for (const badRoot of ["C:\\", "\\\\?\\C:\\repo", "relative\\dir"]) {
   const err = parseProfiles(JSON.stringify({ kinds: { coder: { write: [badRoot] } } }), "profiles.json", "C:\\home", win32);
   expect("message" in err).toBe(true);
  }
 });

 test("rejects malformed JSON, duplicate keys, non-objects, unknown keys, prototype keys, and bad write/packs/flows", () => {
  const badCases = [
   "{bad json",
   "[]",
   "null",
   '{"kinds":{"a":{"packs":[]}},"kinds":{}}',
   JSON.stringify({ extra: true, kinds: {} }),
   JSON.stringify({ kinds: [] }),
   JSON.stringify({ kinds: { "bad/role": {} } }),
   JSON.stringify({ kinds: { coder: { unknownKey: 1 } } }),
   '{"kinds":{"__proto__":{}}}',
   '{"kinds":{"coder":{"__proto__":[]}}}',
   JSON.stringify({ kinds: { coder: { write: ["/"] } } }),
   JSON.stringify({ kinds: { coder: { write: ["relative/dir"] } } }),
   JSON.stringify({ kinds: { coder: { write: [] } } }),
   JSON.stringify({ kinds: { coder: { write: 123 } } }),
   JSON.stringify({ kinds: { coder: { packs: ["bad/pack"] } } }),
   JSON.stringify({ kinds: { coder: { flows: ["badflow"] } } }),
   JSON.stringify({ kinds: { coder: { flows: ["pack/a#step"] } } }),
  ];
  for (const raw of badCases) {
   const out = parseProfiles(raw, "/home/u/.reflex/profiles.json", "/home/u", posix);
   expect("message" in out).toBe(true);
  }
 });
});

describe("loadProfiles & loadReflexes integration", () => {
 test("auto-trusts <home>/profiles.json, hash-trusts <repo>/.reflex/profiles.json, and overrides per kind", () => {
  const dir = tempDir("trust");
  const root = join(dir, "repo");
  const home = join(dir, "home");
  mkdirSync(join(root, ".reflex"), { recursive: true });
  mkdirSync(home, { recursive: true });
  const userJson = JSON.stringify({
   kinds: {
    researcher: { write: "none", packs: ["git-safety"] },
    coder: { packs: ["git-safety"] },
   },
  });
  const projJson = JSON.stringify({
   kinds: {
    coder: { write: [join(root, "src")], packs: ["node-pnpm"] },
   },
  });
  writeFileSync(join(home, "profiles.json"), userJson);
  writeFileSync(join(root, ".reflex", "profiles.json"), projJson);

  const untrusted = loadReflexes({ root, home, project: { key: "k", root }, isTrusted: () => false });
  expect(untrusted.errors).toEqual([]);
  expect(untrusted.untrustedProfiles).toEqual([{ path: join(root, ".reflex", "profiles.json"), hash: sha256(projJson) }]);
  expect(untrusted.profiles?.kinds.coder?.packs).toEqual(["git-safety"]);
  expect(untrusted.profiles?.kinds.researcher?.write).toEqual({ roots: [] });

  const trusted = loadReflexes({
   root,
   home,
   project: { key: "k", root },
   isTrusted: (h) => h === sha256(projJson),
  });
  expect(trusted.errors).toEqual([]);
  expect(trusted.untrustedProfiles).toBeUndefined();
  expect(trusted.profiles?.kinds.researcher?.write).toEqual({ roots: [] });
  expect(trusted.profiles?.kinds.coder?.packs).toEqual(["node-pnpm"]);
  expect(trusted.profiles?.kinds.coder?.write?.roots).toHaveLength(1);
 });

 test("refuses symlinked profiles.json and malformed files while keeping valid rules loaded", () => {
  const dir = tempDir("symlink");
  const root = join(dir, "repo");
  const home = join(dir, "home");
  mkdirSync(join(root, ".reflex"), { recursive: true });
  mkdirSync(home, { recursive: true });
  const target = join(dir, "secret.json");
  writeFileSync(target, JSON.stringify({ kinds: { coder: { write: "none" } } }));
  symlinkSync(target, join(home, "profiles.json"));
  writeFileSync(join(home, "ok.md"), "---\non: tool\nmatch: command~ping\ndo: inject\n---\nOK\n");

  const loaded = loadReflexes({ root, home, project: { key: "k", root }, isTrusted: () => true });
  expect(loaded.reflexes.map((r) => r.id)).toEqual(["ok"]);
  expect(loaded.errors).toHaveLength(1);
  expect(loaded.errors[0]!.path).toBe(join(home, "profiles.json"));
  expect(loaded.profiles).toBeUndefined();
 });

 test("activeProfileFor ignores prototype keys and filter helpers restrict pack rules & signal-start pack flows", () => {
  const dir = tempDir("filter");
  const root = join(dir, "repo");
  const home = join(dir, "home");
  mkdirSync(join(home, "packs", "git-safety"), { recursive: true });
  mkdirSync(join(home, "packs", "tdd-rail"), { recursive: true });
  mkdirSync(join(home, "packs", "citation-pack"), { recursive: true });
  mkdirSync(join(root, ".reflex"), { recursive: true });

  writeFileSync(join(home, "user-rule.md"), "---\non: tool\nmatch: command~x\ndo: inject\n---\nU\n");
  writeFileSync(join(home, "packs", "git-safety", "gs.md"), "---\non: tool\nmatch: command~x\ndo: inject\n---\nGS\n");
  writeFileSync(join(home, "packs", "tdd-rail", "tr.md"), "---\non: tool\nmatch: command~x\ndo: inject\n---\nTR\n");
  writeFileSync(join(home, "packs", "tdd-rail", "tdd-flow.md"), "---\nflow: 1\nstart: prompt text~tdd\n---\n## facts\nx: ok\n## s\nwhen: x=?\nact: cmd \"t\"\nok: => x=ok\nT.\n## d\nwhen: x=ok\nterminal: done\nD.\n");
  writeFileSync(join(home, "packs", "citation-pack", "citation-check.md"), "---\nflow: 1\nstart: parent\n---\n## facts\nx: ok\n## s\nwhen: x=?\nact: cmd \"c\"\nok: => x=ok\nC.\n## d\nwhen: x=ok\nterminal: done\nD.\n");
  writeFileSync(join(home, "profiles.json"), JSON.stringify({
   kinds: { researcher: { write: "none", packs: ["git-safety"], flows: ["pack/citation-check"] } },
  }));

  const loaded = loadReflexes({ root, home, project: { key: "k", root }, isTrusted: () => true });
  expect(activeProfileFor(loaded.profiles, "toString")).toBeUndefined();
  expect(activeProfileFor(loaded.profiles, "unknown")).toBeUndefined();
  const prof = activeProfileFor(loaded.profiles, "researcher");
  expect(prof).toBeDefined();

  expect(packNameOf(join(home, "packs", "git-safety", "gs.md"), home)).toBe("git-safety");
  expect(packNameOf(join(home, "user-rule.md"), home)).toBeUndefined();

  expect(filterReflexesByProfile(loaded.reflexes, home, prof).map((r) => r.id)).toEqual(["user-rule", "gs"]);
  expect(filterFlowsByProfile(loaded.flows, home, prof).map((f) => f.id)).toEqual(["citation-check"]);
 });

 test("expands ~/ write roots against os.homedir() (or explicit userHome), never opts.home", () => {
  const dir = tempDir("tilde-home");
  const root = join(dir, "repo");
  const home = join(dir, "reflex-home");
  const customUserHome = join(dir, "custom-user");
  mkdirSync(join(root, ".reflex"), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(customUserHome, { recursive: true });
  writeFileSync(join(home, "profiles.json"), JSON.stringify({ kinds: { tildeuser: { write: ["~/allowed"] } } }));

  const normExpected = (base: string) => {
   const joined = join(base, "allowed").replace(/\\/g, "/");
   return process.platform === "win32" ? joined.toLowerCase() : joined;
  };

  // Default userHome uses os.homedir(), NOT opts.home ($REFLEX_HOME)
  const defaultLoaded = loadReflexes({ root, home, project: { key: "k", root }, isTrusted: () => true });
  expect(defaultLoaded.errors).toEqual([]);
  expect(defaultLoaded.profiles?.kinds.tildeuser?.write?.roots).toEqual([normExpected(homedir())]);
  expect(defaultLoaded.profiles?.kinds.tildeuser?.write?.roots).not.toEqual([normExpected(home)]);

  // Explicit userHome seam overrides os.homedir() for deterministic isolated fixtures
  const explicitLoaded = loadReflexes({ root, home, userHome: customUserHome, project: { key: "k", root }, isTrusted: () => true });
  expect(explicitLoaded.errors).toEqual([]);
  expect(explicitLoaded.profiles?.kinds.tildeuser?.write?.roots).toEqual([normExpected(customUserHome)]);
 });

 test("expands $ROOT write roots against project.root and rejects escapes or missing projectRoot", () => {
  const raw = JSON.stringify({
   kinds: {
    worker: { write: ["$ROOT/workspace/reports", "$ROOT/workspace/drafts/"] },
    full: { write: ["$ROOT"] },
   },
  });
  const okPosix = parseProfiles(raw, "profiles.json", "/home/alice", posix, "/opt/proj");
  expect("message" in okPosix).toBe(false);
  if ("message" in okPosix) throw new Error(okPosix.message);
  expect(okPosix.kinds.worker?.write?.roots).toEqual(["/opt/proj/workspace/reports", "/opt/proj/workspace/drafts"]);
  expect(okPosix.kinds.full?.write?.roots).toEqual(["/opt/proj"]);

  const okWin = parseProfiles(
   JSON.stringify({ kinds: { worker: { write: ["$ROOT\\out\\reports"] } } }),
   "profiles.json",
   "C:\\Users\\Alice",
   win32,
   "D:\\Work\\Proj",
  );
  expect("message" in okWin).toBe(false);
  if ("message" in okWin) throw new Error(okWin.message);
  expect(okWin.kinds.worker?.write?.roots).toEqual(["d:/work/proj/out/reports"]);

  expect("message" in parseProfiles(raw, "profiles.json", "/home/alice", posix)).toBe(true);
  expect(
   "message" in
    parseProfiles(
     JSON.stringify({ kinds: { worker: { write: ["$ROOT/../escape"] } } }),
     "profiles.json",
     "/home/alice",
     posix,
     "/opt/proj",
    ),
  ).toBe(true);
 });
});
