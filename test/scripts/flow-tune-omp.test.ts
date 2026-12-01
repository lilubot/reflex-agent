import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findOmpSessions, loadOmpSessions, tuneOnce, tuneOmp, type Set_ } from "../../scripts/flow-tune.ts";
import { replayPack } from "../../scripts/flow-replay.ts";
import { compileSkill, type IR } from "../../scripts/compile-skill.ts";

const FLOW = `---
flow: 1
start: prompt text~go
---
## facts
stage: a|b|done

## closed
when: stage=done
terminal: done
Done.

## first
when: stage=a|?
act: command~^tool begin\\b
ok: => stage=b
Run tool begin.

## second
when: stage=b|?
act: command~^tool finish\\b
ok: => stage=done
Run tool finish.
`;

// first's ok is conditional, so a run can execute first's act and still stall there (the relax case)
const FLOW_STALL = FLOW.replace("ok: => stage=b", "ok: text~^perfect => stage=b");
const FLOW_TOOL = FLOW.replace("act: command~^tool begin\\b", "act: tool~^bash$").replace("ok: => stage=b", "ok: text~^perfect => stage=b");

const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });
const say = (text: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
const call = (id: string, command: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] } });
const result = (id: string, text: string) => ({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: "bash", content: text, isError: false } });

// two passing runs refuse `tool finish` out of turn and stall at "first"; one walks the flow to done
const OOT = [user("go"), call("c1", "tool finish"), result("c1", "ok"), say("All done.")];
const CLEAN = [user("go"), call("c1", "tool begin"), result("c1", "ok"), call("c2", "tool finish"), result("c2", "ok"), say("All done.")];

const writeSessions = (dir: string, rows: Record<string, unknown[]>) => {
  for (const [name, rs] of Object.entries(rows)) writeFileSync(join(dir, name), rs.map((r) => JSON.stringify(r)).join("\n") + "\n");
};

test("CC admission counts independent passing runs, not repeated divergences", () => {
 const source = "---\nname: count-runs\ndescription: Count runs.\n---\n\n1. Run `git status`.\n2. Run `git add .`.\n";
 const { ir, files, report } = compileSkill(source, "SKILL.md", { mode: "deterministic" });
 expect(report.admitted).toBe(true);
 const artifacts = Object.entries(files).map(([path, content]) => ({ path, content }));
 const events = ["git add .", "git add .", "git status", "git add ."].flatMap((command, i) => [
  { type: "assistant", message: { id: `m${i}`, content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "ok" }] } },
 ]);
 const replay = replayPack(artifacts, "count-runs", events);
 expect(replay.divergences.filter((d) => d.kind === "act")).toHaveLength(2);
 expect(replay.done).toBe(true);
 const row = (id: string): Set_["pass"][number] => ({
  run: { id, task: "count-runs", arm: "road", rep: 1, pass: true },
  replay,
 });
 expect(tuneOnce(ir, "count-runs", { pass: [row("one")], fail: [], commands: [] }).ir.steps[0]!.admit).toBeUndefined();
 expect(tuneOnce(ir, "count-runs", { pass: [row("one"), row("two")], fail: [], commands: [] }).ir.steps[0]!.admit).toContain("git add .");
});

test("flow-tune recompiles cleanly and preserves all admitted outputs on refusal", () => {
 const dir = mkdtempSync(join(tmpdir(), "ft-write-"));
 try {
  const skill = join(dir, "SKILL.md"), input = join(dir, "input.json"), prompt = join(dir, "prompt.md"), out = join(dir, "out");
  writeFileSync(prompt, "Fix the CI failure.\n");
  const source = "---\nname: tdd-guard\ndescription: Guard test-driven work.\n---\n\n1. Run `bun test`.\n";
  const setSource = (text: string) => {
   writeFileSync(skill, text);
   writeFileSync(input, JSON.stringify(compileSkill(text, "SKILL.md", { mode: "deterministic" }).ir));
  };
  const run = () => Bun.spawnSync({ cmd: [process.execPath, "scripts/flow-tune.ts", "fix-ci", "--runs", dir, "--skill", skill, "--ir", input, "--prompt", prompt, "--out", out, "--rounds", "0"], cwd: join(import.meta.dir, "../..") });
  writeFileSync(join(dir, "results.jsonl"), "");
  setSource(source + "If output contains `tests failed`, halt and inspect the failure first.\n");
  expect(run().exitCode).toBe(0);
  const stale = join(out, "result-01-tests-failed.md");
  const unrelated = join(out, "notes.md");
  expect(existsSync(stale)).toBe(true);
  writeFileSync(unrelated, "User notes.\n");

  setSource(source);
  expect(run().exitCode).toBe(0);
  expect(existsSync(stale)).toBe(false);
  expect(readFileSync(unrelated, "utf8")).toBe("User notes.\n");
  const files = ["ir.json", "tune-report.json", "SKILL.md", "tdd-guard.md"];
  const before = files.map((f) => readFileSync(join(out, f), "utf8"));

  writeFileSync(skill, source.replace("bun test", "pnpm test"));
  const refusedIr = JSON.parse(readFileSync(input, "utf8")) as IR;
  refusedIr.done.body = "A different done message.";
  writeFileSync(input, JSON.stringify(refusedIr));
  const refused = run();
  expect(refused.stdout.toString()).toContain("REFUSED");
  expect(refused.exitCode).toBe(1);
  expect(files.map((f) => readFileSync(join(out, f), "utf8"))).toEqual(before);

  const missingSkill = Bun.spawnSync({ cmd: [process.execPath, "scripts/flow-tune.ts", "fix-ci", "--runs", dir], cwd: join(import.meta.dir, "../..") });
  expect(missingSkill.exitCode).toBe(64);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("OMP tuner rejects partial packs and does not infer pass from rule-only or errored completion", () => {
 const rule = { path: "guard.md", content: "---\non: prompt\nmatch: text~go\nstate: active\ndo: block\n---\nStop.\n" };
 const failed = [{ id: "err", rows: [user("go"), say("error: failed")] }];
 const broken = { path: "broken.md", content: "---\nflow: 1\n---\nNo steps.\n" };
 expect(() => tuneOmp([rule, broken], failed)).toThrow("broken.md");
 expect(tuneOmp([rule], failed).runs[0]).toMatchObject({ done: false, pass: false, divergences: ["pack/guard :: rule block pack/guard"] });
 expect(tuneOmp([rule], [{ id: "rule-only", rows: [user("go")] }]).runs[0]).toMatchObject({ done: false, pass: false });
 expect(tuneOmp([rule], [{ ...failed[0]!, pass: true }]).proposals).toMatchObject([{ kind: "disable-block", rule: "pack/guard" }]);
 expect(tuneOmp(FLOW, [{ id: "err", rows: [...CLEAN.slice(0, -1), say("error: failed")] }]).runs[0]).toMatchObject({ done: true, pass: false });
 expect(tuneOmp(FLOW, [{ id: "complete", rows: CLEAN.slice(0, -1) }]).runs[0]).toMatchObject({ done: true, pass: true });
 expect(tuneOmp(FLOW, [{ id: "stalled", rows: OOT }]).runs[0]).toMatchObject({ done: false, pass: false });
});

test("OMP scope proposals replay a once-session guard before moving a refusal", () => {
 const pack = [
  { path: "flow.md", content: FLOW_STALL.replace("start: prompt text~go", "start: tool command~^tool begin$") },
  { path: "guard.md", content: "---\non: tool\nmatch: command~^check$\nonce: session\ndo: block\n---\nWait.\n" },
 ];
 const evidence = [
  user("other"), call("before", "check"), result("before", "ok"),
  call("start", "tool begin"), result("start", "retry"), call("after", "check"),
 ];
 const failing = [user("other"), call("start", "tool begin"), result("start", "retry"), call("after", "check")];
 const out = tuneOmp(pack, [{ id: "pass", rows: evidence, pass: true }, { id: "fail", rows: failing, pass: false }]);
 expect(out.runs.map((r) => r.divergences.filter((d) => d.includes("rule block pack/guard")))).toEqual([
  ["pack/guard :: rule block pack/guard :: check"], ["first :: rule block pack/guard :: check"],
 ]);
 expect(out.proposals.filter((p) => p.rule === "pack/guard")).toEqual([]);
});

test("OMP stalls with the same step name retain the owning flow", () => {
 const pack = [
  { path: "owner.md", content: FLOW_STALL },
  { path: "other.md", content: FLOW_STALL.replace("text~go", "text~other").replace("tool begin", "tool other") },
 ];
 const runs = ["one", "two"].map((id) => ({ id, rows: [user("go"), call("c1", "tool begin"), result("c1", id)], pass: true }));
 const out = tuneOmp(pack, runs);
 expect(out.proposals).toMatchObject([{ kind: "relax", step: "first", flow: "pack/owner", text: expect.stringContaining("pack/owner#first") }]);
});

test("OMP tuner CLI reads nested pack rules, and verdict basenames must identify one session", () => {
 const dir = mkdtempSync(join(tmpdir(), "ft-nested-pack-"));
 try {
  const pack = join(dir, "pack"), root = join(dir, "sessions"), seat = join(root, "seat");
  mkdirSync(join(pack, "rules"), { recursive: true });
  mkdirSync(seat, { recursive: true });
  writeFileSync(join(pack, "flow.md"), FLOW);
  writeFileSync(join(pack, "rules", "guard.md"), "---\non: tool\nmatch: command~^tool finish$\ndo: block\n---\nWait.\n");
  writeSessions(seat, { "session.jsonl": CLEAN });
  const verdicts = join(dir, "verdicts.json");
  writeFileSync(verdicts, JSON.stringify({ pass: ["session"] }));
  const proc = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../scripts/flow-tune.ts"), "--sessions", root, "--pack", pack, "--verdicts", verdicts, "--json"]);
  expect(proc.exitCode).toBe(0);
  expect(JSON.parse(proc.stdout.toString())).toMatchObject({ proposals: [{ kind: "scope-when-flow", rule: "pack/guard" }] });
  writeSessions(root, { "session.jsonl": CLEAN });
  expect(() => loadOmpSessions(root, verdicts)).toThrow('ambiguous session verdict "session"');
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("OMP tuner uses recorded hook order for results instead of scoring the sidecar as a session", () => {
 const dir = mkdtempSync(join(tmpdir(), "ft-batch-"));
 try {
  const flow = readFileSync(join(import.meta.dir, "../../conformance/flows/act-ok.md"), "utf8");
  const batch = call("c1", "tool read");
  batch.message.content.push(call("c2", "tool read").message.content[0]!);
  const rows = [user("begin batch"), batch, result("c1", '{"end": true}'), result("c2", '{"duplicate": false}')];
  writeSessions(dir, { "session.jsonl": rows, "log-live.jsonl": [{ kind: "result", call: "c2" }, { kind: "result", call: "c1" }] });
  const sessions = loadOmpSessions(dir);
  expect(sessions.map((s) => s.id)).toEqual(["session.jsonl"]);
  expect(tuneOmp(flow, sessions).runs[0]?.finalStep).toBe("finish");
  expect(tuneOmp(flow, [{ id: "fallback", rows }]).runs[0]?.finalStep).toBe("work");
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("flow-tune OMP mode", () => {
  test("admits a command refused out of turn in two passing runs and reports the stall", () => {
    const dir = mkdtempSync(join(tmpdir(), "ft-omp-"));
    writeSessions(dir, { "s1.jsonl": OOT, "s2.jsonl": OOT, "s3.jsonl": CLEAN });
    expect(loadOmpSessions(dir).map((s) => s.id)).toEqual(["s1.jsonl", "s2.jsonl", "s3.jsonl"]);
    expect(findOmpSessions(join(dir, "*.jsonl"))).toHaveLength(3); // glob form
    const { runs, proposals } = tuneOmp(FLOW, loadOmpSessions(dir).map((s) => s.id === "s3.jsonl" ? s : { ...s, pass: true }));
    expect(runs.filter((r) => r.pass)).toHaveLength(3); // s1/s2 explicitly labeled, s3 by completion
    const admit = proposals.find((p) => p.kind === "admit")!;
    expect(admit.step).toBe("first");
    expect(admit.runs).toBe(2);
    expect(admit.text).toContain("tool finish");
    const demote = proposals.find((p) => p.kind === "demote")!;
    expect(demote.step).toBe("first");
    expect(demote.runs).toBe(2);
  });

  test("a verdicts file replaces the heuristic: failing runs contribute no proposals", () => {
    const dir = mkdtempSync(join(tmpdir(), "ft-omp-"));
    writeSessions(dir, { "s1.jsonl": OOT, "s2.jsonl": OOT });
    writeFileSync(join(dir, "verdicts.json"), JSON.stringify({ fail: ["s1.jsonl", "s2.jsonl"] }));
    const sessions = loadOmpSessions(dir, join(dir, "verdicts.json"));
    expect(sessions).toHaveLength(2);
    expect(tuneOmp(FLOW, sessions).proposals).toEqual([]);
  });

  test("a run whose final assistant message contains an error is not passing", () => {
    const dir = mkdtempSync(join(tmpdir(), "ft-omp-"));
    writeSessions(dir, { "err.jsonl": [user("go"), say("error: tool failed")] });
    const { runs, proposals } = tuneOmp(FLOW, loadOmpSessions(dir));
    expect(runs[0]!.pass).toBe(false);
    expect(proposals).toEqual([]);
  });

 test("same-basename sessions keep their own command evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "ft-omp-"));
  const ran = [user("go"), call("c1", "tool begin"), result("c1", "meh"), say("All done.")];
  const not = [user("go"), call("c1", "other"), result("c1", "meh"), say("All done.")];
  for (const [sub, rows] of [["a", ran], ["b", ran], ["z", not]] as const) {
   mkdirSync(join(dir, sub));
   writeFileSync(join(dir, sub, "session.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }
  const { runs, proposals } = tuneOmp(FLOW_STALL, loadOmpSessions(dir).map((s) => ({ ...s, pass: true })));
  expect(runs).toHaveLength(3); // three same-basename sessions, one run each
  const relax = proposals.find((p) => p.kind === "relax")!;
  expect(relax.step).toBe("first");
  expect(relax.runs).toBe(3);
  expect(relax.text).toContain("2 ran its act"); // a and b ran it; z's commands must not overwrite theirs
  expect(proposals.some((p) => p.kind === "demote")).toBe(false);
 });

 test("a tool~ act is matched against the tool name, not the command text", () => {
  const dir = mkdtempSync(join(tmpdir(), "ft-omp-"));
  const rows = [user("go"), call("c1", "do work"), result("c1", "meh"), say("All done.")];
  writeSessions(dir, { "r1.jsonl": rows, "r2.jsonl": rows });
  const { proposals } = tuneOmp(FLOW_TOOL, loadOmpSessions(dir).map((s) => ({ ...s, pass: true })));
  const relax = proposals.find((p) => p.kind === "relax")!;
  expect(relax.step).toBe("first");
  expect(relax.text).toContain("2 ran its act"); // both called bash, whose name the act declares
  expect(proposals.some((p) => p.kind === "demote")).toBe(false);
 });

 test("one session repeating an out-of-turn command counts once", () => {
  const dir = mkdtempSync(join(tmpdir(), "ft-omp-"));
  const twice = [user("go"), call("c1", "tool finish"), result("c1", "ok"), call("c2", "tool finish"), result("c2", "ok"), say("All done.")];
  writeSessions(dir, { "s1.jsonl": twice });
  expect(tuneOmp(FLOW, loadOmpSessions(dir).map((s) => ({ ...s, pass: true }))).proposals).toEqual([]); // one run, repeated divergence: below the >=2 threshold
 });

 test("a bare relative glob scans the working directory; **/ matches at any depth", () => {
  const dir = mkdtempSync(join(tmpdir(), "ft-glob-"));
  writeSessions(dir, { "s1.jsonl": OOT });
  mkdirSync(join(dir, "a", "b"), { recursive: true });
  writeSessions(join(dir, "a"), { "top.jsonl": OOT });
  writeSessions(join(dir, "a", "b"), { "deep.jsonl": OOT });
  const cwd = process.cwd();
  process.chdir(dir);
  try {
   expect(findOmpSessions("*.jsonl")).toEqual(["s1.jsonl"]); // cwd, not the filesystem root
   expect(findOmpSessions("**/*.jsonl")).toEqual([join("a", "b", "deep.jsonl"), join("a", "top.jsonl"), "s1.jsonl"]); // root-level and nested
  } finally { process.chdir(cwd); }
  expect(findOmpSessions(join(dir, "**", "*.jsonl"))).toEqual([join(dir, "a", "b", "deep.jsonl"), join(dir, "a", "top.jsonl"), join(dir, "s1.jsonl")]);
 });

 test("R2: comma-AND act matcher is evaluated via matcherHits without crashing", () => {
  const dir = mkdtempSync(join(tmpdir(), "ft-r2-"));
  const flowAnd = FLOW_STALL.replace("act: command~^tool begin\\b", "act: tool~^bash$,command~^tool begin\\b");
  const rows = [user("go"), call("c1", "tool begin"), result("c1", "meh"), say("All done.")];
  writeSessions(dir, { "r1.jsonl": rows, "r2.jsonl": rows });
  const { proposals } = tuneOmp(flowAnd, loadOmpSessions(dir).map((s) => ({ ...s, pass: true })));
  const relax = proposals.find((p) => p.kind === "relax")!;
  expect(relax.step).toBe("first");
  expect(relax.text).toContain("2 ran its act");
 });

 test("R2 + R1: tuneOmp matches path~ steps via callsOf and proposes scope-when-flow for pack rules", () => {
  const flowEdit = FLOW_STALL
   .replace("act: command~^tool begin\\b", "act: tool~^edit$,path~^src/")
   .replace("ok: text~^perfect => stage=b", "ok: text~^perfect => stage=b");
  const pack = [
   { path: "flow.md", content: flowEdit },
   { path: "block-fin.md", content: "---\non: tool\nmatch: tool~^bash$,command~^tool finish\\b\ndo: block\n---\nWait.\n" },
  ];
  const rows = [
   user("go"),
   { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/a.ts" } }] } },
   { type: "message", message: { role: "toolResult", toolCallId: "e1", toolName: "edit", content: "meh", isError: false } },
   call("c2", "tool finish"),
   result("c2", "ok"),
   say("All done."),
  ];
  const { proposals } = tuneOmp(pack, [{ id: "r1", rows, pass: true }, { id: "r2", rows, pass: true }]);
  expect(proposals.some((p) => p.kind === "relax" && p.step === "first")).toBe(true);
  expect(proposals.some((p) => p.kind === "disable-block" && p.rule === "pack/block-fin")).toBe(true);
 });

 test("tuneOnce scopes unscoped blocks with when: flow: before disabling and safely handles empty-command path steps", () => {
  const skill = "---\nname: path-rail\ndescription: Edit then push.\n---\n1. Run `bun test`.\n2. Edit `src/`.\n3. Run `git push`.\n";
  const ir: IR = {
   trigger: ["path-rail"],
   steps: [
    { name: "test", command: "bun test", idempotent: true, body: "Run bun test.", cites: [4] },
    { name: "edit-src", command: "", tool: "edit|write", path: "^src/", idempotent: false, body: "Edit src/.", cites: [5] },
    { name: "push", command: "git push", idempotent: false, body: "Run git push.", cites: [6] },
   ],
   done: { body: "Done.", cites: [6] },
   blocks: [{ command: "git push", body: "Run bun test before git push.", cites: [4] }],
   moments: [],
   residual: [],
  };
  const compiled = compileSkill(skill, "path-rail", { mode: "ir", ir, state: "shadow" });
  const art = Object.entries(compiled.files).map(([path, content]) => ({ path, content }));
  const passEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "bun test" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
   { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "u2", name: "Edit", input: { file_path: "src/app.ts", new_string: "x" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u2", content: "ok" }] } },
   { type: "assistant", message: { id: "m3", content: [{ type: "tool_use", id: "u3", name: "Bash", input: { command: "git push" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u3", content: "pushed" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const failEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "git push" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "pushed" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const train: Set_ = {
   pass: [
    { run: { id: "p1", task: "t", arm: "a", rep: 1, pass: true }, replay: replayPack(art, "path-rail", passEvents), calls: [{ tool: "bash", command: "bun test" }, { tool: "edit", path: "src/app.ts" }, { tool: "bash", command: "git push" }] },
    { run: { id: "p2", task: "t", arm: "a", rep: 2, pass: true }, replay: replayPack(art, "path-rail", passEvents), calls: [{ tool: "bash", command: "bun test" }, { tool: "edit", path: "src/app.ts" }, { tool: "bash", command: "git push" }] },
   ],
   fail: [
    { run: { id: "f1", task: "t", arm: "a", rep: 1, pass: false }, replay: replayPack(art, "path-rail", failEvents), calls: [{ tool: "bash", command: "git push" }] },
   ],
   commands: ["bun test", "git push"],
  };
  const { ir: nextIr, ops } = tuneOnce(ir, "path-rail", train);
  expect(nextIr.blocks[0]?.enabled).not.toBe(false);
  expect(nextIr.blocks[0]?.when).toBe("flow:pack/path-rail#s1-test");
  expect(ops.some((o) => o.includes("scope block"))).toBe(true);
 });

 test("tuneOnce on director: true IR scopes to valid lowered child/root flow#step without dangling refs", () => {
  const skill = [
   "---",
   "name: dir-skill",
   "description: Lint, build, test, and push.",
   "---",
   "1. Run `bun run lint`.",
   "2. Run `bun run build`.",
   "3. Run `bun test`.",
   "4. Run `git push`.",
  ].join("\n");
  const ir: IR = {
   trigger: ["dir-skill"],
   profile: { director: true, posture: "shadow-guided", factStrategy: "ok-fail", freshness: "reentry", subagent: "none" },
   steps: [
    { name: "lint", command: "bun run lint", idempotent: true, body: "Run bun run lint.", cites: [5] },
    { name: "build", command: "bun run build", idempotent: true, body: "Run bun run build.", cites: [6] },
    { name: "test", command: "bun test", idempotent: true, body: "Run bun test.", cites: [7] },
    { name: "push", command: "git push", idempotent: false, body: "Run git push.", cites: [8] },
   ],
   done: { body: "Done.", cites: [8] },
   blocks: [{ command: "git push", body: "Complete prep before git push.", cites: [8] }],
   moments: [],
   residual: [],
  };
  const compiled = compileSkill(skill, "dir-skill", { mode: "ir", ir, state: "shadow", skipShadowSafety: true });
  expect(compiled.report.admitted).toBe(true);
  const art = Object.entries(compiled.files).map(([path, content]) => ({ path, content }));
  const passEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "bun run lint" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
   { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "u2", name: "Bash", input: { command: "bun run build" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u2", content: "ok" }] } },
   { type: "assistant", message: { id: "m3", content: [{ type: "tool_use", id: "u3", name: "Bash", input: { command: "bun test" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u3", content: "ok" }] } },
   { type: "assistant", message: { id: "m4", content: [{ type: "tool_use", id: "u4", name: "Bash", input: { command: "git push" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u4", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const failAtPrep = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "git push" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const trainNoFail: Set_ = {
   pass: [{ run: { id: "p1", task: "t", arm: "a", rep: 1, pass: true }, replay: replayPack(art, "dir-skill", passEvents) }],
   fail: [],
   commands: [],
  };
  const tunedNoFail = tuneOnce(ir, "dir-skill", trainNoFail);
  expect(tunedNoFail.ir.blocks[0]?.when).toBe("flow:pack/dir-skill-child#s1-lint");
  const recompiledNoFail = compileSkill(skill, "dir-skill", { mode: "ir", ir: tunedNoFail.ir, state: "shadow" });
  expect(recompiledNoFail.report.admitted).toBe(true);
  expect(recompiledNoFail.report.shadowSafety?.passed).toBe(true);

  const trainWithFail: Set_ = {
   pass: trainNoFail.pass,
   fail: [{ run: { id: "f1", task: "t", arm: "a", rep: 1, pass: false }, replay: replayPack(art, "dir-skill", failAtPrep) }],
   commands: [],
  };
  const tunedWithFail = tuneOnce(ir, "dir-skill", trainWithFail);
  expect(tunedWithFail.ir.blocks[0]?.enabled).not.toBe(false);
  expect(tunedWithFail.ir.blocks[0]?.when).toBe("flow:pack/dir-skill-child#s1-lint");
  expect(compileSkill(skill, "dir-skill", { mode: "ir", ir: tunedWithFail.ir, state: "shadow" }).report.admitted).toBe(true);
 });

 test("tuneOnce does not admit empty-command tool/path steps or bypass !idempotent", () => {
  const skill = "---\nname: oot-path\ndescription: Test then edit.\n---\n1. Run `bun test`.\n2. Edit `src/`.\n";
  const ir: IR = {
   trigger: ["oot-path"],
   steps: [
    { name: "test", command: "bun test", idempotent: true, body: "Run bun test.", cites: [4] },
    { name: "edit-src", command: "", tool: "edit|write", path: "^src/", idempotent: false, body: "Edit src/.", cites: [5] },
   ],
   done: { body: "Done.", cites: [5] },
   blocks: [],
   moments: [],
   residual: [],
  };
  const compiled = compileSkill(skill, "oot-path", { mode: "ir", ir, state: "shadow" });
  const art = Object.entries(compiled.files).map(([path, content]) => ({ path, content }));
  const ootEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Edit", input: { file_path: "src/app.ts", new_string: "x" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const train: Set_ = {
   pass: [
    { run: { id: "p1", task: "t", arm: "a", rep: 1, pass: true }, replay: replayPack(art, "oot-path", ootEvents) },
    { run: { id: "p2", task: "t", arm: "a", rep: 2, pass: true }, replay: replayPack(art, "oot-path", ootEvents) },
   ],
   fail: [],
   commands: [],
  };
  const { ir: nextIr } = tuneOnce(ir, "oot-path", train);
  expect(nextIr.steps[0]?.admit ?? []).toEqual([]);
 });

 test("tuneOnce preservesCatches requires per-run catch preservation across blocks and directiveRules", () => {
  const skill = "---\nname: catch-drop\ndescription: Lint, test, push.\n---\n1. Run `bun run lint`.\n2. Run `bun test`.\n3. Run `git push`.\n";
  const ir: IR = {
   trigger: ["catch-drop"],
   steps: [
    { name: "lint", command: "bun run lint", idempotent: true, body: "Run bun run lint.", cites: [4] },
    { name: "test", command: "bun test", idempotent: true, body: "Run bun test.", cites: [5] },
    { name: "push", command: "git push", idempotent: false, body: "Run git push.", cites: [6] },
   ],
   done: { body: "Done.", cites: [6] },
   blocks: [{ command: "git push", body: "Complete lint and test first.", cites: [4] }],
   directiveRules: [
    { on: "tool", match: "tool~^bash$,command~^git\\s+push\\b", do: "block", body: "Directive guard.", line: 4 },
   ],
   moments: [],
   residual: [],
  };
  const compiled = compileSkill(skill, "catch-drop", { mode: "ir", ir, state: "shadow" });
  const art = Object.entries(compiled.files).map(([path, content]) => ({ path, content }));
  const passEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "bun run lint" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
   { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "u2", name: "Bash", input: { command: "bun test" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u2", content: "ok" }] } },
   { type: "assistant", message: { id: "m3", content: [{ type: "tool_use", id: "u3", name: "Bash", input: { command: "git push" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u3", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const failAtStep1 = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "git push" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const failAtStep2 = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "bun run lint" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
   { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "u2", name: "Bash", input: { command: "git push" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u2", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const train: Set_ = {
   pass: [{ run: { id: "p1", task: "t", arm: "a", rep: 1, pass: true }, replay: replayPack(art, "catch-drop", passEvents) }],
   fail: [
    { run: { id: "f1", task: "t", arm: "a", rep: 1, pass: false }, replay: replayPack(art, "catch-drop", failAtStep1) },
    { run: { id: "f2", task: "t", arm: "a", rep: 2, pass: false }, replay: replayPack(art, "catch-drop", failAtStep2) },
   ],
   commands: [],
  };
  const { ir: nextIr } = tuneOnce(ir, "catch-drop", train);
  // Must NOT scope to #s1-lint because that would silently drop f2's catch at #s2-test
  expect(nextIr.blocks[0]?.when).not.toBe("flow:pack/catch-drop#s1-lint");
  expect(nextIr.blocks[0]?.enabled).toBe(false);

  // Also verify directiveRules with no shadowing block applies the exact same per-run preservesCatches guard
  const dirOnlyIr: IR = { ...ir, blocks: [] };
  const dirCompiled = compileSkill(skill, "catch-drop", { mode: "ir", ir: dirOnlyIr, state: "shadow" });
  const dirArt = Object.entries(dirCompiled.files).map(([path, content]) => ({ path, content }));
  const dirTrain: Set_ = {
   pass: [{ run: { id: "p1", task: "t", arm: "a", rep: 1, pass: true }, replay: replayPack(dirArt, "catch-drop", passEvents) }],
   fail: [
    { run: { id: "f1", task: "t", arm: "a", rep: 1, pass: false }, replay: replayPack(dirArt, "catch-drop", failAtStep1) },
    { run: { id: "f2", task: "t", arm: "a", rep: 2, pass: false }, replay: replayPack(dirArt, "catch-drop", failAtStep2) },
   ],
   commands: [],
  };
  const { ir: nextDirIr } = tuneOnce(dirOnlyIr, "catch-drop", dirTrain);
  expect(nextDirIr.directiveRules ?? []).toEqual([]);
 });

 test("tuneOmp selects the root flow instead of alphabetical *-child.md", () => {
  const pack = [
   {
    path: "ship-child.md",
    content: "---\nflow: 1\nstart: parent\n---\n## facts\nv: yes\n## verify\nwhen: v=?\nact: tool~^bash$,command~^bun test\\b\nok: => v=yes\nVerify.\n## cdone\nwhen: v=yes\nterminal: done\nDone.\n",
   },
   {
    path: "ship.md",
    content: "---\nflow: 1\nstart: prompt text~\\bship\\b\n---\n## facts\np: yes\n## prep\nwhen: ship-child=?\nrun: pack/ship-child\nPrep.\n## push\nwhen: ship-child=done, p=?\nact: tool~^bash$,command~^git push\\b\nok: => p=yes\nPush.\n## done\nwhen: p=yes\nterminal: done\nDone.\n",
   },
   {
    path: "block-push.md",
    content: "---\non: tool\nmatch: tool~^bash$,command~^git push\\b\ndo: block\n---\nWait.\n",
   },
  ];
  const passRows = [
   user("ship it"),
   call("c1", "bun test"),
   result("c1", "ok"),
   call("c2", "git push"),
   result("c2", "ok"),
   say("All done."),
  ];
  const { proposals } = tuneOmp(pack, [{ id: "s1", rows: passRows, pass: true }]);
  const scopeProp = proposals.find((p) => p.kind === "scope-when-flow");
  expect(scopeProp).toBeDefined();
  expect(scopeProp!.text).toContain("flow:pack/ship#prep");
  expect(scopeProp!.text).not.toContain("pack/ship-child");
 });

 test("ownStepRan applies default edit/write/ast_edit tool filter on path-only steps so Read does not count", () => {
  const skill = "---\nname: path-read\ndescription: Edit src.\n---\n1. Edit `src/`.\n";
  const ir: IR = {
   trigger: ["path-read"],
   steps: [
    { name: "edit-src", command: "", path: "^src/", success: "MARKER_NEVER_SEEN", idempotent: false, body: "Edit src/.", cites: [4] },
   ],
   done: { body: "Done.", cites: [4] },
   blocks: [],
   moments: [],
   residual: [],
  };
  const compiled = compileSkill(skill, "path-read", { mode: "ir", ir, state: "shadow" });
  const art = Object.entries(compiled.files).map(([path, content]) => ({ path, content }));
  const readOnlyEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Read", input: { file_path: "src/app.ts" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "code" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const train: Set_ = {
   pass: [
    { run: { id: "p1", task: "t", arm: "a", rep: 1, pass: true }, replay: replayPack(art, "path-read", readOnlyEvents), calls: [{ tool: "read", path: "src/app.ts" }] },
    { run: { id: "p2", task: "t", arm: "a", rep: 2, pass: true }, replay: replayPack(art, "path-read", readOnlyEvents), calls: [{ tool: "read", path: "src/app.ts" }] },
   ],
   fail: [],
   commands: [],
  };
  const { ir: nextIr, ops } = tuneOnce(ir, "path-read", train);
  expect(nextIr.steps[0]?.success).toBe("MARKER_NEVER_SEEN");
  expect(ops.some((o) => o.startsWith("relax step"))).toBe(false);
 });

 test("Tier 5 (B1d): nested session.jsonl keeps distinct relative IDs and counts multi-session ruleHits", () => {
  const dir = mkdtempSync(join(tmpdir(), "ft-omp-nested-"));
  const pack = [
   { path: "flow.md", content: FLOW },
   { path: "block-fin.md", content: "---\non: tool\nmatch: tool~^bash$,command~^tool finish\\b\ndo: block\n---\nWait.\n" },
  ];
  for (const sub of ["a", "b"]) {
   mkdirSync(join(dir, sub), { recursive: true });
   writeFileSync(join(dir, sub, "session.jsonl"), CLEAN.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }
  const sessions = loadOmpSessions(dir);
  expect(sessions.map((s) => s.id)).toEqual(["a/session.jsonl", "b/session.jsonl"]);
  const { proposals } = tuneOmp(pack, sessions);
  const ruleProp = proposals.find((p) => p.kind === "disable-block" || p.kind === "scope-when-flow");
  expect(ruleProp).toBeDefined();
  expect(ruleProp!.runs).toBe(2);
 });

 test("Tier 5 (R2-2): tuneOnce relaxes rather than demotes non-word-ending commands (ls ., git add .) and recognizes owner()", () => {
  const skill = "---\nname: dot-cmd\ndescription: List and commit.\n---\n\n<!-- reflex:step name=list-cwd command=\"ls .\" success=\"NEVER_SEEN\" idempotent=true body=\"List cwd.\" -->\n<!-- reflex:step name=commit command=\"git commit\" body=\"Commit.\" -->\n";
  const compiled = compileSkill(skill, "dot-cmd", { state: "shadow" });
  expect(compiled.report.admitted).toBe(true);
  const art = Object.entries(compiled.files).map(([path, content]) => ({ path, content }));
  const events = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "ls ." } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "file.txt" }] } },
   { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "u2", name: "Bash", input: { command: "git commit -m ok" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u2", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const train: Set_ = {
   pass: [
    { run: { id: "p1", task: "t", arm: "a", rep: 1, pass: true }, replay: replayPack(art, "dot-cmd", events), calls: [{ tool: "bash", command: "ls ." }, { tool: "bash", command: "git commit -m ok" }] },
    { run: { id: "p2", task: "t", arm: "a", rep: 2, pass: true }, replay: replayPack(art, "dot-cmd", events), calls: [{ tool: "bash", command: "ls ." }, { tool: "bash", command: "git commit -m ok" }] },
   ],
   fail: [],
   commands: [],
  };
  const { ir: relaxedIr, ops } = tuneOnce(compiled.ir, "dot-cmd", train);
  expect(ops.some((o) => o.startsWith('relax step "list-cwd"'))).toBe(true);
  expect(ops.some((o) => o.startsWith('demote step "list-cwd"'))).toBe(false);
  expect(relaxedIr.steps[0]?.success).toBeUndefined();
  expect(relaxedIr.steps[0]?.enforce).not.toBe(false);

  // Also check out-of-turn owner() matching for non-word-ending `git add .`
  const ootSkill = "---\nname: oot-dot\ndescription: Status then stage.\n---\n1. Run `git status`.\n2. Run `git add .`.\n";
  const ootCompiled = compileSkill(ootSkill, "oot-dot", { state: "shadow" });
  expect(ootCompiled.report.admitted).toBe(true);
  const ootArt = Object.entries(ootCompiled.files).map(([path, content]) => ({ path, content }));
  const ootEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "git add ." } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
   { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "u2", name: "Bash", input: { command: "git status" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u2", content: "clean" }] } },
   { type: "assistant", message: { id: "m3", content: [{ type: "tool_use", id: "u3", name: "Bash", input: { command: "git add ." } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u3", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const ootTrain: Set_ = {
   pass: [
    { run: { id: "p1", task: "t", arm: "a", rep: 1, pass: true }, replay: replayPack(ootArt, "oot-dot", ootEvents) },
    { run: { id: "p2", task: "t", arm: "a", rep: 2, pass: true }, replay: replayPack(ootArt, "oot-dot", ootEvents) },
   ],
   fail: [],
   commands: [],
  };
  const { ir: admittedIr, ops: ootOps } = tuneOnce(ootCompiled.ir, "oot-dot", ootTrain);
  expect(admittedIr.steps[0]?.admit).toContain("git add .");
  expect(ootOps.some((o) => o.includes("admit `git add .`"))).toBe(true);
 });

 test("Tier 5 (Gap 4): subshell-wrapped (ls .) and (git add .) match in tuneOnce relax and owner()", () => {
  const skill = "---\nname: subshell-dot\ndescription: Subshell list and commit.\n---\n\n<!-- reflex:step name=list-cwd command=\"ls .\" success=\"NEVER_SEEN\" idempotent=true body=\"List cwd.\" -->\n<!-- reflex:step name=commit command=\"git commit\" body=\"Commit.\" -->\n";
  const compiled = compileSkill(skill, "subshell-dot", { state: "shadow" });
  expect(compiled.report.admitted).toBe(true);
  const art = Object.entries(compiled.files).map(([path, content]) => ({ path, content }));
  const events = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "(ls .)" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "file.txt" }] } },
   { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "u2", name: "Bash", input: { command: "git commit -m ok" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u2", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const train: Set_ = {
   pass: [
    { run: { id: "p1", task: "t", arm: "a", rep: 1, pass: true }, replay: replayPack(art, "subshell-dot", events), calls: [{ tool: "bash", command: "(ls .)" }, { tool: "bash", command: "git commit -m ok" }] },
    { run: { id: "p2", task: "t", arm: "a", rep: 2, pass: true }, replay: replayPack(art, "subshell-dot", events), calls: [{ tool: "bash", command: "(ls .)" }, { tool: "bash", command: "git commit -m ok" }] },
   ],
   fail: [],
   commands: [],
  };
  const { ir: relaxedIr, ops } = tuneOnce(compiled.ir, "subshell-dot", train);
  expect(ops.some((o) => o.startsWith('relax step "list-cwd"'))).toBe(true);
  expect(ops.some((o) => o.startsWith('demote step "list-cwd"'))).toBe(false);
  expect(relaxedIr.steps[0]?.success).toBeUndefined();
  expect(relaxedIr.steps[0]?.enforce).not.toBe(false);

  // Out-of-turn owner() matching for subshell-wrapped `(git add .)`
  const ootSkill = "---\nname: subshell-oot\ndescription: Status then stage.\n---\n1. Run `git status`.\n2. Run `git add .`.\n";
  const ootCompiled = compileSkill(ootSkill, "subshell-oot", { state: "shadow" });
  expect(ootCompiled.report.admitted).toBe(true);
  const ootArt = Object.entries(ootCompiled.files).map(([path, content]) => ({ path, content }));
  const ootEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "(git add .)" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
   { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "u2", name: "Bash", input: { command: "git status" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u2", content: "clean" }] } },
   { type: "assistant", message: { id: "m3", content: [{ type: "tool_use", id: "u3", name: "Bash", input: { command: "(git add .)" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u3", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const ootTrain: Set_ = {
   pass: [
    { run: { id: "p1", task: "t", arm: "a", rep: 1, pass: true }, replay: replayPack(ootArt, "subshell-oot", ootEvents) },
    { run: { id: "p2", task: "t", arm: "a", rep: 2, pass: true }, replay: replayPack(ootArt, "subshell-oot", ootEvents) },
   ],
   fail: [],
   commands: [],
  };
  const { ir: admittedIr, ops: ootOps } = tuneOnce(ootCompiled.ir, "subshell-oot", ootTrain);
  expect(admittedIr.steps[0]?.admit).toContain("git add .");
  expect(ootOps.some((o) => o.includes("admit `git add .`"))).toBe(true);
 });
});
