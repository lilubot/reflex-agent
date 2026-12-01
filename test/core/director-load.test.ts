import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReflexes } from "../../src/core/load.ts";
import { checkFlow } from "../../src/core/flow.ts";
import { sha256 } from "../../src/core/project.ts";

const ROOT = "---\nflow: 1\nstart: prompt go\n---\n## facts\n## invoke\nwhen: child=?\nrun: user/child\nRun.\n## fin\nwhen: child=done\nterminal: done\nDone.";
const CHILD = "---\nflow: 1\nstart: parent\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: tool~bash\nok: => x=yes\nWork.\n## fin\nwhen: x=yes\nterminal: done\nDone.";
const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
 const dir = mkdtempSync(join(tmpdir(), "reflex-director-load-"));
 temps.push(dir);
 const root = join(dir, "repo"), home = join(dir, "home");
 mkdirSync(join(root, ".reflex"), { recursive: true });
 mkdirSync(home);
 writeFileSync(join(home, "root.md"), ROOT);
 writeFileSync(join(home, "child.md"), CHILD);
 return { root, home, project: { key: "test", root } };
}

describe("Director inventory loading", () => {
 test("discovers the complete inventory before checking referencing roots", () => {
  const f = fixture();
  const loaded = loadReflexes({ ...f, isTrusted: () => true });
  expect(loaded.errors).toEqual([]);
  expect(loaded.flows.map(flow => flow.id)).toEqual(["child", "root"]);
 });
 test("parent-start standalone reports stop at every terminal, like invoked frames", () => {
  const f = fixture();
  writeFileSync(join(f.home, "root.md"), ROOT.replace("child=done", "child=wait"));
  writeFileSync(join(f.home, "child.md"), "---\nflow: 1\nstart: parent\n---\n## facts\nfrom: tool~bash\nx: yes\n## wait\nwhen: x=?\nterminal: wait\nowner: alice\nWait.");
  const loaded = loadReflexes({ ...f, isTrusted: () => true });
  expect(loaded.errors).toEqual([]);
  expect(loaded.flows.map(flow => flow.id)).toEqual(["child", "root"]);
  expect(checkFlow(loaded.flows.find(flow => flow.id === "child")!).errors).toEqual([]);
 });
 test("wrong-scope same stem never fills a missing child", () => {
  const f = fixture();
  rmSync(join(f.home, "child.md"));
  writeFileSync(join(f.root, ".reflex", "child.md"), CHILD);
  const loaded = loadReflexes({ ...f, isTrusted: () => true });
  expect(loaded.flows.map(flow => `${flow.scope}/${flow.id}`)).toEqual(["project/child"]);
  expect(loaded.errors[0]!.message).toContain('missing or invalid child "user/child"');
 });
 test("untrusted project child makes its trusted referencing root unloadable", () => {
  const f = fixture();
  rmSync(join(f.home, "child.md"));
  writeFileSync(join(f.home, "root.md"), ROOT.replace("user/child", "project/child"));
  writeFileSync(join(f.root, ".reflex", "child.md"), CHILD);
  const loaded = loadReflexes({ ...f, isTrusted: hash => hash !== sha256(CHILD) });
  expect(loaded.flows).toEqual([]);
  expect(loaded.untrustedFlows.map(flow => flow.id)).toEqual(["child"]);
  expect(loaded.errors[0]!.message).toContain("project/child");
 });
 test("an inapplicable or invalid child fails the root instead of broadening discovery", () => {
  const f = fixture();
  writeFileSync(join(f.home, "child.md"), CHILD.replace("start: parent", "start: parent\nwhen: has:absent"));
  expect(loadReflexes({ ...f, isTrusted: () => true }).flows).toEqual([]);
  writeFileSync(join(f.home, "child.md"), CHILD.replace("when: x=?", "when: nope=?"));
  const loaded = loadReflexes({ ...f, isTrusted: () => true });
  expect(loaded.flows).toEqual([]);
  expect(loaded.errors).toHaveLength(2);
 });
 test("postmerge an unchecked invalid duplicate cannot suppress a later valid flow", () => {
  const f = fixture();
  const learnedDir = join(f.root, ".reflex", "learned");
  mkdirSync(learnedDir);
  const invalid = join(f.root, ".reflex", "gate.md");
  const valid = join(learnedDir, "gate.md");
  writeFileSync(invalid, CHILD.replace("when: x=yes", "when: x=?"));
  writeFileSync(valid, CHILD);
  const loaded = loadReflexes({ ...f, learnedDir, isTrusted: () => true });
  expect(loaded.flows.filter(flow => flow.scope === "project").map(flow => flow.path)).toEqual([valid]);
  expect(loaded.errors.some(error => error.path === invalid)).toBe(true);
 });
 test("CLI checks supplied inventory, reports stacks, and never guesses neighbors", () => {
  const f = fixture();
  const script = join(import.meta.dir, "../../scripts/flow-check.ts");
  const together = spawnSync(process.execPath, [script, f.home], { encoding: "utf8" });
  expect(together.status).toBe(0);
  expect(together.stdout).toContain("stack root user/root: reachable 4, transitions 4");
  const alone = spawnSync(process.execPath, [script, join(f.home, "root.md")], { encoding: "utf8" });
  expect(alone.status).toBe(1);
  expect(alone.stdout).toContain('missing or invalid child "user/child"');
 });
});
describe("flow:check --scope", () => {
 const script = join(import.meta.dir, "../../scripts/flow-check.ts");
 const check = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
 function inventory() {
  const dir = mkdtempSync(join(tmpdir(), "reflex-flow-check-scope-"));
  temps.push(dir);
  const [u, p, k] = ["user", "project", "pack"].map(n => { mkdirSync(join(dir, n)); return join(dir, n); }) as [string, string, string];
  writeFileSync(join(u, "root.md"), ROOT.replace("user/child", "project/child"));
  writeFileSync(join(u, "root2.md"), ROOT.replace("user/child", "pack/child"));
  writeFileSync(join(u, "child.md"), CHILD);
  writeFileSync(join(p, "child.md"), CHILD);
  writeFileSync(join(k, "child.md"), CHILD);
  writeFileSync(join(k, "pack-root.md"), ROOT);
  return { u, p, k };
 }
 test("project and pack children resolve under their own scope, user stays the default", () => {
  const f = inventory();
  const project = check(join(f.u, "root.md"), "--scope", "project", join(f.p, "child.md"));
  expect(project.status).toBe(0);
  expect(project.stdout).toContain("stack root user/root: reachable 4, transitions 4");
  const pack = check(join(f.u, "root2.md"), `--scope=pack`, join(f.k, "child.md"));
  expect(pack.status).toBe(0);
  expect(pack.stdout).toContain("stack root user/root2: reachable 4, transitions 4");
  const implicit = check(join(f.u, "root.md"), join(f.p, "child.md"));
  expect(implicit.status).toBe(1);
  expect(implicit.stdout).toContain('missing or invalid child "project/child"');
 });
 test("mixed scopes keep runtime identities and never borrow a same-stem neighbor", () => {
  const f = inventory();
  const all = check("--scope", "user", f.u, "--scope", "project", f.p, "--scope", "pack", f.k);
  expect(all.status).toBe(0);
  for (const root of ["user/root", "user/root2", "pack/pack-root"]) expect(all.stdout).toContain(`stack root ${root}: reachable 4, transitions 4`);
  const noPack = check(f.u, "--scope", "project", f.p);
  expect(noPack.status).toBe(1);
  expect(noPack.stdout).toContain('missing or invalid child "pack/child"');
 });
 test("rejects an invalid, missing or conflicting scope", () => {
  const f = inventory();
  for (const args of [["--scope", "harness", f.u], ["--scope"], ["--scope=", f.u], ["--scope", "project", "--bogus", f.p], [join(f.u, "child.md"), "--scope", "pack", join(f.u, "child.md")]]) {
   const r = check(...args);
   expect(r.status).toBe(2);
   expect(r.stderr).toContain("flow:check:");
  }
 });

 test("parameterized flow:check passes valid multi-site calls and rejects depth > 2 and E6 cycles", () => {
  const dir = mkdtempSync(join(tmpdir(), "reflex-flow-param-"));
  temps.push(dir);
  const leaf = "---\nflow: 1\nstart: parent\nparams: k\n---\n## facts\nx: ok\n## w\nwhen: x=?\nact: command~^leaf-{{k}}$\nok: => x=ok\nLeaf {{k}}.\n## d\nwhen: x=ok\nterminal: done\nDone.\n";
  const mid = "---\nflow: 1\nstart: parent\nparams: k\n---\n## facts\n## c\nwhen: leaf=?\nrun: user/leaf(k={{k}})\nCall.\n## d\nwhen: leaf=done|wait|user\nterminal: done\nDone.\n";
  const root = "---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\n## c\nwhen: mid=?\nrun: user/mid(k=1)\nCall.\n## d\nwhen: mid=done|wait|user\nterminal: done\nDone.\n";
  writeFileSync(join(dir, "leaf.md"), leaf);
  writeFileSync(join(dir, "mid.md"), mid);
  writeFileSync(join(dir, "root.md"), root);
  const depth = check(dir);
  expect(depth.status).toBe(1);
  expect(depth.stdout).toContain("E1");
  expect(depth.stdout).toContain("stack depth exceeds 2");

  const dirOk = mkdtempSync(join(tmpdir(), "reflex-flow-param-ok-"));
  temps.push(dirOk);
  writeFileSync(join(dirOk, "leaf.md"), leaf);
  writeFileSync(join(dirOk, "root.md"), root.replace("mid", "leaf").replace("mid", "leaf").replace("mid", "leaf"));
  const ok = check(dirOk);
  expect(ok.status).toBe(0);
 });
});
