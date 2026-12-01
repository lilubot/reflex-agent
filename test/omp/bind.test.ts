// Adapter regression for #258: a subagent's dispatch record binds its write roots,
// only its `tool` signal carries `outside`, and a main session never binds.
// User scope needs no trust ceremony; drives the shared fake host like targets.test.ts.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { projectKey } from "../../src/core/index.ts";
import reflex from "../../src/omp/index.ts";
import type { LogRow } from "../../src/types.ts";
import { makePi, type BranchEntry } from "./fake-host.ts";

let home = "";
let repo = "";
let oldEnv: string | undefined;
const roots: string[] = [];
const block = { block: true, reason: "Outside.\n— reflex user/bind" };

beforeEach(() => {
 home = mkdtempSync(join(tmpdir(), "reflex-home-"));
 repo = mkdtempSync(join(tmpdir(), "reflex-repo-"));
 mkdirSync(join(repo, ".reflex"), { recursive: true });
 oldEnv = process.env.REFLEX_HOME;
 process.env.REFLEX_HOME = home;
 writeFileSync(join(home, "bind.md"), "---\non: tool\nmatch: outside~(?:^|\\n)(?:edit|write)\\s\ndo: block\n---\nOutside.\n");
});

afterEach(() => {
 if (oldEnv === undefined) delete process.env.REFLEX_HOME;
 else process.env.REFLEX_HOME = oldEnv;
 rmSync(home, { recursive: true, force: true });
 rmSync(repo, { recursive: true, force: true });
 for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const root = (): string => {
 const dir = mkdtempSync(join(tmpdir(), "reflex-root-"));
 roots.push(dir);
 return dir;
};

const start = async (branch: BranchEntry[], sub = true) => {
 const fake = makePi(repo, { branch });
 if (sub) fake.ctx.agent = { ...fake.ctx.agent, kind: "sub" };
 reflex(fake.pi);
 await fake.emit("session_start", {});
 return fake;
};

const init = (task: string): BranchEntry => ({ type: "session_init", task });

test("a bound child's relative write outside the root is blocked (#258)", async () => {
 const fake = await start([init(`Do it.\nreflex-bind: write=${root()}`)]); // cwd is the repo, a different checkout
 expect(await fake.emit("tool_call", { toolName: "edit", input: { path: "src/a.py" } })).toEqual(block);
 // same child, same binding: an absolute path under the root is allowed
 const bound = roots[0]!;
 expect(await fake.emit("tool_call", { toolName: "write", input: { path: join(bound, "ok.txt") } })).toBeUndefined();
});

test("a write=none child is blocked writing anywhere", async () => {
 const fake = await start([init(`Read only.\nreflex-bind: write=none`)]);
 expect(await fake.emit("tool_call", { toolName: "write", input: { path: join(root(), "x.txt") } })).toEqual(block);
});

test("an unbound child is never blocked by outside rules", async () => {
 const fake = await start([init("No bind line in this dispatch.")]);
 expect(await fake.emit("tool_call", { toolName: "edit", input: { path: "src/a.py" } })).toBeUndefined();
});

test("a child with no session_init entry on the branch is unbound", async () => {
 const fake = await start([{ type: "custom", customType: "dev.reflex.writer", data: {} }]);
 expect(await fake.emit("tool_call", { toolName: "edit", input: { path: "src/a.py" } })).toBeUndefined();
});

test("a main session never binds, whatever its branch carries", async () => {
 const fake = await start([init(`Main prompt.\nreflex-bind: write=${root()}`)], false);
 expect(await fake.emit("tool_call", { toolName: "edit", input: { path: "src/a.py" } })).toBeUndefined();
});

test("only the first session_init binds: a later wider line does not widen it", async () => {
 const a = root();
 const b = root();
 const fake = await start([init(`First.\nreflex-bind: write=${a}`), init(`Second.\nreflex-bind: write=${b}`)]);
 expect(await fake.emit("tool_call", { toolName: "write", input: { path: join(b, "x.txt") } })).toEqual(block);
 expect(await fake.emit("tool_call", { toolName: "write", input: { path: join(a, "y.txt") } })).toBeUndefined();
});

test("round and train have independent scoped bindings for relative and absolute paths", async () => {
 const allowed = join(repo, "src", "round");
 const trainRoot = join(repo, "src", "round-trip");
 const fake = await start([init(`Work.\nreflex-bind: write=${allowed}`)]);
 const train = await start([init(`Train.\nREFLEX-BIND: write=${trainRoot}`)]);
 for (const path of ["src/round/a.ts", join(allowed, "a.ts")]) {
  expect(await fake.emit("tool_call", { toolName: "edit", input: { path } })).toBeUndefined();
  expect(await train.emit("tool_call", { toolName: "edit", input: { path } })).toEqual(block);
 }
 for (const path of ["src/round-trip/a.ts", join(trainRoot, "a.ts")]) {
  expect(await fake.emit("tool_call", { toolName: "edit", input: { path } })).toEqual(block);
  expect(await train.emit("tool_call", { toolName: "edit", input: { path } })).toBeUndefined();
 }
 expect(await fake.emit("tool_call", { toolName: "edit", input: { path: "src/round/../a.ts" } })).toEqual(block);
});

test("the tool log row carries no outside key", async () => {
 const fake = await start([init(`Do it.\nreflex-bind: write=${root()}`)]);
 await fake.emit("tool_call", { toolName: "edit", input: { path: "src/a.py" } });
 const rows = readFileSync(join(home, "log", `${projectKey(repo)}.jsonl`), "utf-8")
  .split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogRow);
 const toolRows = rows.filter((r) => r.kind === "tool");
 expect(toolRows).toHaveLength(1);
 expect("outside" in toolRows[0]!).toBe(false);
});

test("reflex-bind: flow= alone leaves write unbound while enforcing the inherited flow", async () => {
 writeFileSync(join(home, "two.md"), "---\nflow: 1\nstart: parent\n---\n## facts\na: ok\nb: ok\n## s1\nwhen: a=?\nact: command~^step1$\nok: => a=ok\nStep 1.\n## s2\nwhen: a=ok, b=?\nact: command~^step2$\nok: => b=ok\nStep 2.\n## fin\nwhen: b=ok\nterminal: done\nDone.\n");
 const two = await start([init("Work.\nreflex-bind: flow=user/two")]);
 // write is unbound: edit outside root is NOT blocked by bind.md (delivers inherited step 1)
 expect(await two.emit("tool_call", { toolName: "edit", input: { path: "src/a.py" } })).toEqual({
  additionalContext: 'Flow two, step "s1": Step 1.',
 });
 // inherited flow blocks out-of-turn act
 expect(await two.emit("tool_call", { toolName: "bash", input: { command: "step2" } })).toMatchObject({ block: true });
});

test("combined write= and flow= enforces both; invalid binding fails closed on both; grandchild does not inherit", async () => {
 writeFileSync(join(home, "rail.md"), "---\nflow: 1\nstart: parent\n---\n## facts\na: ok\nb: ok\n## s1\nwhen: a=?\nact: command~^step1$\nok: => a=ok\nStep 1.\n## s2\nwhen: a=ok, b=?\nact: command~^step2$\nok: => b=ok\nStep 2.\n## fin\nwhen: b=ok\nterminal: done\nDone.\n");
 const allowed = root();
 const combined = await start([init(`Work.\nreflex-bind: write=${allowed}; flow=user/rail`)]);
 expect(await combined.emit("tool_call", { toolName: "write", input: { path: join(root(), "bad.txt") } })).toEqual(block);
 expect(await combined.emit("tool_call", { toolName: "write", input: { path: join(allowed, "ok.txt") } })).toEqual({
  additionalContext: 'Flow rail, step "s1": Step 1.',
 });
 expect(await combined.emit("tool_call", { toolName: "bash", input: { command: "step2" } })).toMatchObject({ block: true });

 const invalid = await start([init(`Work.\nreflex-bind: write=${allowed}; flow=bad`)]);
 expect(await invalid.emit("tool_call", { toolName: "write", input: { path: join(allowed, "ok.txt") } })).toEqual(block);
 expect(await invalid.emit("tool_call", { toolName: "bash", input: { command: "step2" } })).toBeUndefined();

 const grandchild = await start([init("Grandchild work without bind.")]);
 expect(await grandchild.emit("tool_call", { toolName: "bash", input: { command: "step2" } })).toBeUndefined();
});

const PARENT_FLOW = "---\nflow: 1\nstart: parent\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^check$\nok: => x=yes\nCheck first.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n";

test.each([
 ["missing", "user/missing", undefined, undefined],
 ["untrusted", "project/untrusted", ".reflex/untrusted.md", "start: parent"],
 ["has-gated", "user/has-gated", "has-gated.md", "start: parent\nwhen: has:missing-marker"],
 ["remote-gated", "user/remote-gated", "remote-gated.md", "start: parent\nwhen: remote~github"],
 ["unsupported start", "user/wrong", "wrong.md", "start: stop text~^done$"],
] as const)("a %s inherited flow blocks every child tool instead of applying a partial binding", async (_label, key, file, startLine) => {
 writeFileSync(join(home, "valid.md"), PARENT_FLOW);
 if (file && startLine) writeFileSync(join(key.startsWith("project/") ? repo : home, file), PARENT_FLOW.replace("start: parent", startLine));
 const fake = await start([init(`Work.\nreflex-bind: flow=user/valid,${key}`)]);
 const reason = expect.stringContaining(`reflex-bind: cannot inherit flow(s): ${key}`);
 expect(fake.notifies).toContainEqual(reason);
 expect(await fake.emit("before_agent_start", { prompt: "Work.", systemPrompt: "" })).toBeUndefined();
 expect(await fake.emit("tool_call", { toolName: "bash", input: { command: "git commit -m finished" } })).toEqual({ block: true, reason });
 expect(await fake.emit("tool_call", { toolName: "read", input: { path: "README.md" } })).toEqual({ block: true, reason });
 const log = readFileSync(join(home, "log", `${projectKey(repo)}.jsonl`), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogRow);
 expect(log).toContainEqual(expect.objectContaining({ kind: "flow", flow: key, event: "reject", reason }));
 expect(log.some((row) => row.kind === "flow" && row.event === "start")).toBe(false);
});

test("a valid inherited result-start flow waits for its trigger", async () => {
 writeFileSync(join(home, "deferred.md"), PARENT_FLOW.replace("start: parent", "start: result text~^begin$"));
 const fake = await start([init("Work.\nreflex-bind: flow=user/deferred")]);
 expect(await fake.emit("tool_call", { toolName: "bash", toolCallId: "probe", input: { command: "probe" } })).toBeUndefined();
 expect(await fake.emit("tool_result", { toolName: "bash", toolCallId: "probe", content: [{ type: "text", text: "not yet" }], isError: false })).toBeUndefined();
 const restored = await start(fake.entries());
 expect(await restored.emit("tool_call", { toolName: "bash", toolCallId: "trigger", input: { command: "probe" } })).toBeUndefined();
 expect(await restored.emit("tool_result", { toolName: "bash", toolCallId: "trigger", content: [{ type: "text", text: "begin" }], isError: false }))
  .toEqual({ additionalContext: 'Flow deferred, step "work": Check first.' });
});

test("a lazily resolved bad key blocks tools, and a corrected flow can bind after restart", async () => {
 const fake = await start([]);
 fake.append(init("Work.\nreflex-bind: flow=user/late"));
 expect(await fake.emit("tool_call", { toolName: "bash", input: { command: "git status" } })).toMatchObject({ block: true });
 expect(fake.notifies).toContainEqual(expect.stringContaining("user/late"));
 writeFileSync(join(home, "late.md"), PARENT_FLOW);
 await fake.emit("session_switch", {});
 expect(await fake.emit("tool_call", { toolName: "bash", input: { command: "check" } }))
  .toEqual({ additionalContext: 'Flow late, step "work": Check first.' });
});

test("reflex-bind: kind= overrides ctx.agent.name, ctx.agent.name falls back, and 3-role team profiles enforce write/packs/flows", async () => {
 writeFileSync(
  join(home, "rev-only.md"),
  "---\non: tool\nmatch: tool~^write$\nwhen: kind:reviewer\ndo: block\n---\nReviewer blocked.\n",
 );
 writeFileSync(
  join(home, "coder-only.md"),
  "---\non: tool\nmatch: tool~^write$\nwhen: kind:coder\ndo: block\n---\nCoder blocked.\n",
 );

 // 1. reflex-bind: kind=reviewer overrides ctx.agent.name="worker"
 const boundFake = makePi(repo, { branch: [init("Review.\nreflex-bind: kind=reviewer")] });
 boundFake.ctx.agent = { kind: "sub", id: "s1", name: "worker", depth: 1 };
 reflex(boundFake.pi);
 await boundFake.emit("session_start", {});
 expect(await boundFake.emit("tool_call", { toolName: "write", input: { path: "a.ts" } })).toEqual({
  block: true,
  reason: "Reviewer blocked.\n— reflex user/rev-only",
 });

 // 2. Fallback to ctx.agent.name="reviewer" when reflex-bind: kind= and REFLEX_KIND are absent
 const prevKind = process.env.REFLEX_KIND;
 delete process.env.REFLEX_KIND;
 try {
  const nameFake = makePi(repo, { branch: [init("Review without bind kind.")] });
  nameFake.ctx.agent = { kind: "sub", id: "s2", name: "reviewer", depth: 1 };
  reflex(nameFake.pi);
  await nameFake.emit("session_start", {});
  expect(await nameFake.emit("tool_call", { toolName: "write", input: { path: "a.ts" } })).toEqual({
   block: true,
   reason: "Reviewer blocked.\n— reflex user/rev-only",
  });
 } finally {
  if (prevKind === undefined) delete process.env.REFLEX_KIND;
  else process.env.REFLEX_KIND = prevKind;
 }

 // 3. 3-role custom team profile (researcher, coder, deployer)
 mkdirSync(join(home, "packs", "git-safety"), { recursive: true });
 mkdirSync(join(home, "packs", "tdd-rail"), { recursive: true });
 mkdirSync(join(home, "packs", "citation-pack"), { recursive: true });
 writeFileSync(join(home, "packs", "git-safety", "gs.md"), "---\non: tool\nmatch: command~push-gs\ndo: block\n---\nGS blocked.\n");
 writeFileSync(join(home, "packs", "tdd-rail", "tr.md"), "---\non: tool\nmatch: command~tdd-op\ndo: block\n---\nTDD blocked.\n");
 writeFileSync(
  join(home, "packs", "citation-pack", "citation-check.md"),
  "---\nflow: 1\nstart: parent\n---\n## facts\ncited: ok\n## cite\nwhen: cited=?\nact: command~^cite$\nok: => cited=ok\nVerify citations.\n## done\nwhen: cited=ok\nterminal: done\nDone.\n",
 );
 writeFileSync(
  join(home, "profiles.json"),
  JSON.stringify({
   kinds: {
    researcher: { write: "none", packs: ["git-safety"], flows: ["pack/citation-check"] },
    coder: { packs: ["tdd-rail"] },
    deployer: { write: [join(repo, "deploy")], packs: ["git-safety", "tdd-rail"] },
   },
  }),
 );

 const oldKind = process.env.REFLEX_KIND;
 try {
  process.env.REFLEX_KIND = "researcher";
  const resPi = await start([], false);
  // write: none blocks writes via outside~
  expect(await resPi.emit("tool_call", { toolName: "write", input: { path: join(repo, "src/a.ts") } })).toEqual(block);
  // packs: ["git-safety"] allows gs, gates off tdd-rail; flows: ["pack/citation-check"] activates
  expect(await resPi.emit("tool_call", { toolName: "bash", input: { command: "tdd-op" } })).toEqual({
   additionalContext: expect.stringContaining('Flow citation-check, step "cite"'),
  });
  expect(await resPi.emit("tool_call", { toolName: "bash", input: { command: "push-gs" } })).toMatchObject({ block: true });
  // flows: ["pack/citation-check"] auto-activates start: parent flow and holds stop
  expect(await resPi.emit("session_stop", { text: "done" })).toMatchObject({ decision: "block", reason: expect.stringContaining("pack/citation-check") });

  process.env.REFLEX_KIND = "coder";
  const coderPi = await start([], false);
  expect(await coderPi.emit("tool_call", { toolName: "bash", input: { command: "tdd-op" } })).toMatchObject({ block: true });
  expect(await coderPi.emit("tool_call", { toolName: "bash", input: { command: "push-gs" } })).toBeUndefined();
  expect(await coderPi.emit("session_stop", { text: "done" })).toBeUndefined();

  process.env.REFLEX_KIND = "deployer";
  const depPi = await start([], false);
  expect(await depPi.emit("tool_call", { toolName: "write", input: { path: join(repo, "deploy/out.txt") } })).toBeUndefined();
  expect(await depPi.emit("tool_call", { toolName: "write", input: { path: join(repo, "src/bad.ts") } })).toEqual(block);
  expect(await depPi.emit("tool_call", { toolName: "bash", input: { command: "tdd-op" } })).toMatchObject({ block: true });
  expect(await depPi.emit("tool_call", { toolName: "bash", input: { command: "push-gs" } })).toMatchObject({ block: true });
 } finally {
  if (oldKind === undefined) delete process.env.REFLEX_KIND;
  else process.env.REFLEX_KIND = oldKind;
 }
});

test("profiles.json write: [~/allowed] expands against os.homedir() when REFLEX_HOME differs from homedir()", async () => {
 expect(home).not.toBe(homedir());
 writeFileSync(join(home, "profiles.json"), JSON.stringify({ kinds: { tildeuser: { write: ["~/allowed"] } } }));
 const oldKind = process.env.REFLEX_KIND;
 process.env.REFLEX_KIND = "tildeuser";
 try {
  const fake = await start([], false);
  expect(await fake.emit("tool_call", { toolName: "write", input: { path: "~/allowed/x.ts" } })).toBeUndefined();
  expect(await fake.emit("tool_call", { toolName: "write", input: { path: join(homedir(), "allowed", "y.ts") } })).toBeUndefined();
  expect(await fake.emit("tool_call", { toolName: "write", input: { path: "~/other/x.ts" } })).toEqual(block);
 } finally {
  if (oldKind === undefined) delete process.env.REFLEX_KIND;
  else process.env.REFLEX_KIND = oldKind;
 }
});
