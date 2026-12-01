import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReplayRuleEvaluator, loadPackArtifacts, replayPack, replayResults, type PackArtifact } from "../../scripts/flow-replay.ts";

const FLOW = readFileSync(join(import.meta.dir, "..", "..", "conformance", "flows", "act-ok.md"), "utf8");

test("CC replay rejects a malformed flow even beside a valid rule", () => {
 const rule = { path: "guard.md", content: "---\non: prompt\nmatch: text~go\nstate: active\ndo: block\n---\nStop.\n" };
 const broken = { path: "broken.md", content: "---\nflow: 1\n---\nNo steps.\n" };
 expect(() => replayPack([rule, broken], "go", [])).toThrow("broken.md");
 expect(replayPack([rule], "go", [])).toMatchObject({ done: false, ruleDivergences: [{ rule: "pack/guard" }] });
});

test("CC replay rejects invalid flow state before forcing shadow, including batches with no selected runs", () => {
 const broken = { path: "bad-state.md", content: FLOW.replace(/^flow: 1$/m, "flow: 1\nstate: invalid") };
 const dir = mkdtempSync(join(tmpdir(), "replay-"));
 try {
  writeFileSync(join(dir, "results.jsonl"), "");
  expect(() => replayResults([broken], "go", dir, () => false)).toThrow('bad state value "invalid"');
  expect(() => replayPack([broken], "go", [])).toThrow('bad state value "invalid"');
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CC replay never treats another flow's identically named terminal step as completion", () => {
 const waiting = { path: "waiting.md", content: FLOW };
 const terminal = {
  path: "terminal.md",
  content: "---\nflow: 1\nstart: prompt text~^other$\n---\n## facts\nx: yes\n## open\nwhen: x=?\nterminal: done\nDone.\n",
 };
 const result = replayPack([waiting, terminal], "begin batch", []);
 expect(result).toMatchObject({ started: true, done: false, finalStep: "open" });
});

test("CC replay reports an ineligible inherited flow instead of treating its rejection as a catch", () => {
 const result = replayPack([{ path: "bound.md", content: FLOW }], "", [], {
  isSub: true, bindText: "reflex-bind: flow=pack/missing",
 });
 expect(result).toMatchObject({ diagnostics: [expect.stringContaining("cannot inherit flow(s): pack/missing")], done: false, divergences: [] });
});

test("CC replay records the owning rule's current step without leaking fields between calls", () => {
 const pack = [
  { path: "a-waiting.md", content: FLOW.replace("act: command~^tool read\\b", "act: command~^different$") },
  { path: "z-current.md", content: FLOW },
  {
   path: "check-next.md",
   content: "---\non: tool\nmatch: command~^trip$\nwhen: flow:pack/z-current#finish\ndo: block\n---\nReject next tool.\n",
  },
  {
   path: "a-leaked-content.md",
   content: "---\non: tool\nmatch: command~^trip$,content~unique\ndo: block\n---\nRefuse this combination.\n",
  },
 ];
 const result = replayPack(pack, "begin batch", [
  { type: "assistant", message: { id: "m1", content: [
   { type: "tool_use", id: "read", name: "Bash", input: { command: "tool read" } },
  ] } },
  { type: "user", message: { content: [
   { type: "tool_result", tool_use_id: "read", content: "{\"end\": true}" },
  ] } },
  { type: "assistant", message: { id: "m2", content: [
   { type: "tool_use", id: "edit", name: "Edit", input: { file_path: "note.txt", new_string: "unique" } },
   { type: "tool_use", id: "next", name: "Bash", input: { command: "trip" } },
  ] } },
 ]);
 expect(result.ruleDivergences).toMatchObject([{ event: "tool", rule: "pack/check-next", step: "finish", command: "trip", index: 3 }]);
 expect(result.ruleDivergences[0]?.activeFlows).toEqual([
  { key: "pack/a-waiting", step: "open" }, { key: "pack/z-current", step: "finish" },
 ]);
});

test("duplicate Stop hooks do not spend a once-session rule twice", () => {
 const stop = { type: "system", subtype: "hook_response", hook_event: "Stop" };
 const result = replayPack([{
  path: "stop-once.md",
  content: "---\non: stop\nmatch: text~done\ndo: block\nonce: session\n---\nCheck work.\n",
 }], "", [
  { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "done" }] } },
  stop, stop,
 ], { checkStopOnEnd: true });
 expect(result.ruleDivergences).toMatchObject([{ rule: "pack/stop-once", event: "stop" }]);
});

test("CC replay CLI loads nested pack rules and needs no fallback when the run has its own prompt", () => {
 const dir = mkdtempSync(join(tmpdir(), "replay-nested-"));
 try {
  const pack = join(dir, "pack");
  mkdirSync(join(pack, "rules"), { recursive: true });
  mkdirSync(join(dir, "runs"));
  writeFileSync(join(pack, "rules", "guard.md"), "---\non: prompt\nmatch: text~^go$\ndo: block\n---\nWait.\n");
  writeFileSync(join(dir, "results.jsonl"), JSON.stringify({ id: "r1", task: "t", arm: "a", rep: 1, pass: true, prompt: "go" }));
  writeFileSync(join(dir, "runs", "r1.jsonl"), "");
  const proc = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../scripts/flow-replay.ts"), pack, dir, "--json"]);
  expect(proc.exitCode).toBe(0);
  expect(JSON.parse(proc.stdout.toString())).toMatchObject([{ id: "r1", ruleDivergences: [{ rule: "pack/guard" }] }]);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CC replay reports the file, line, and invalid numeric timing field", () => {
 const dir = mkdtempSync(join(tmpdir(), "replay-timing-"));
 try {
  const results = join(dir, "results.jsonl");
  const transcript = join(dir, "runs", "r.jsonl");
  mkdirSync(join(dir, "runs"));
  const run = JSON.stringify({ id: "r", task: "t", arm: "a", rep: 1, pass: true });
  writeFileSync(results, `\n${run.slice(0, -1)},"seconds":1e309}\n`);
  expect(() => replayResults(FLOW, "begin batch", dir, () => true)).toThrow(`${results}:2: seconds must be a finite number`);
  writeFileSync(results, `${run.slice(0, -1)},"seconds":0.5}\n`);
  writeFileSync(transcript, `{"type":"system"}\n{"type":"result","duration_ms":"50"}\n`);
  expect(() => replayResults(FLOW, "begin batch", dir, () => true)).toThrow(`${transcript}:2: duration_ms must be a finite number`);
  writeFileSync(transcript, `{"type":"result","duration_ms":50,"duration_api_ms":40}\n`);
  expect(replayResults(FLOW, "begin batch", dir, () => true)).toHaveLength(1);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("replayResults skips infrastructure-error rows (they may have no transcript)", () => {
 const dir = mkdtempSync(join(tmpdir(), "replay-"));
 try {
  mkdirSync(join(dir, "runs"));
  writeFileSync(join(dir, "results.jsonl"), [
   { id: "ok", task: "t", arm: "a", rep: 1, pass: true },
   { id: "broken", task: "t", arm: "a", rep: 2, pass: false, error: "setup threw" },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(dir, "runs", "ok.jsonl"), "");
  const rs = replayResults(FLOW, "begin batch", dir, () => true);
  expect(rs.map((r) => r.run.id)).toEqual(["ok"]);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loadPackArtifacts skips SKILL.md and replayPack evaluates R1 when: flow:, R2 path/content/result.tool, and R3 start: parent", () => {
 const dir = mkdtempSync(join(tmpdir(), "replay-pack-"));
 try {
  writeFileSync(join(dir, "SKILL.md"), "---\nname: thin\ndescription: pointer\n---\n# Thin\n");
  writeFileSync(join(dir, "child.md"), [
   "---",
   "flow: 1",
   "start: parent",
   "state: shadow",
   "---",
   "## facts",
   "verified: yes",
   "",
   "## verify",
   "when: verified=?",
   "act: tool~^bash$,command~^bun test\\b",
   "ok: tool~^bash$,text~PASS => verified=yes",
   "Run bun test.",
   "",
   "## cdone",
   "when: verified=yes",
   "terminal: done",
   "Child done.",
  ].join("\n"));
  writeFileSync(join(dir, "director.md"), [
   "---",
   "flow: 1",
   "start: prompt text~\\bship\\b",
   "state: shadow",
   "---",
   "## facts",
   "pushed: yes",
   "",
   "## sub",
   "when: child=?",
   "run: pack/child",
   "Run child.",
   "",
   "## push",
   "when: child=done, pushed=?",
   "act: tool~^bash$,command~^git push\\b",
   "ok: => pushed=yes",
   "Push branch.",
   "",
   "## done",
   "when: pushed=yes",
   "terminal: done",
   "Done.",
  ].join("\n"));
  writeFileSync(join(dir, "block-push.md"), [
   "---",
   "on: tool",
   "match: tool~^bash$,command~^git push\\b",
   "when: flow:pack/director, !flow:pack/director#push",
   "do: block",
   "state: shadow",
   "---",
   "Complete child verify before pushing.",
  ].join("\n"));

  const loaded = loadPackArtifacts(dir, "pack");
  expect(loaded.errors).toEqual([]);
  expect(loaded.flows.map((f) => f.id).sort()).toEqual(["child", "director"]);
  expect(loaded.reflexes.map((r) => r.id)).toEqual(["block-push"]);

  const passEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "bun test" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "PASS" }] } },
   { type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "u2", name: "Bash", input: { command: "git push origin feat" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u2", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const passRep = replayPack(dir, "ship it", passEvents);
  expect(passRep.done).toBe(true);
  expect(passRep.divergences).toEqual([]);
  expect(passRep.ruleDivergences).toEqual([]);

  const failEvents = [
   { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "git push origin feat" } }] } },
   { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
   { type: "system", subtype: "hook_response", hook_event: "Stop" },
  ];
  const failRep = replayPack(dir, "ship it", failEvents);
  expect(failRep.ruleDivergences).toHaveLength(1);
  expect(failRep.ruleDivergences[0]?.rule).toBe("pack/block-push");
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("replayPack enforces R5 subagent isolation, reflex-bind outside writes, and skips Stop", () => {
 const artifacts = [
  {
   path: "sub-rail.md",
   content: [
    "---",
    "flow: 1",
    "start: tool tool~^edit$",
    "when: sub",
    "---",
    "## facts",
    "ok: yes",
    "## check",
    "when: ok=?",
    "act: tool~^bash$,command~^bun test\\b",
    "ok: => ok=yes",
    "Run tests.",
    "## fin",
    "when: ok=yes",
    "terminal: done",
    "Done.",
   ].join("\n"),
  },
  {
   path: "ro-block.md",
   content: "---\non: tool\nmatch: outside~(?:^|\\n)(?:edit|write|ast_edit)\\s\nwhen: sub\ndo: block\n---\nRead-only subagent.\n",
  },
 ];
 const subPass = replayPack(artifacts, "worker task", [
  { type: "assistant", agent_id: "ag1", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Read", input: { file_path: "src/a.ts" } }] } },
  { type: "user", agent_id: "ag1", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "code" }] } },
  { type: "system", subtype: "hook_response", hook_event: "Stop" },
 ], { bindText: "reflex-bind: write=none" });
 expect(subPass.divergences).toEqual([]);

 const subFailOutside = replayPack(artifacts, "worker task", [
  { type: "assistant", agent_id: "ag1", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Edit", input: { file_path: "src/a.ts", new_string: "x" } }] } },
  { type: "user", agent_id: "ag1", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
 ], { bindText: "reflex-bind: write=none" });
 expect(subFailOutside.ruleDivergences).toHaveLength(1);
 expect(subFailOutside.ruleDivergences[0]?.rule).toBe("pack/ro-block");
});

test("replayPack settles start: parent pushes before evaluating on: prompt and start: tool when: flow: rules", () => {
 const child = {
  path: "child.md",
  content: "---\nflow: 1\nstart: parent\nstate: shadow\n---\n## facts\nv: yes\n## verify\nwhen: v=?\nact: tool~^bash$,command~^bun test\\b\nok: => v=yes\nVerify.\n## cdone\nwhen: v=yes\nterminal: done\nDone.\n",
 };
 const promptPack = [
  child,
  {
   path: "director.md",
   content: "---\nflow: 1\nstart: prompt text~\\bship\\b\nstate: shadow\n---\n## facts\np: yes\n## sub\nwhen: child=?\nrun: pack/child\nSub.\n## push\nwhen: child=done, p=?\nact: tool~^bash$,command~^git push\\b\nok: => p=yes\nPush.\n## done\nwhen: p=yes\nterminal: done\nDone.\n",
  },
  {
   path: "prompt-rule.md",
   content: "---\non: prompt\nmatch: text~\\bship\\b\nwhen: flow:pack/child#verify\ndo: block\nstate: shadow\n---\nChild active on prompt.\n",
  },
 ];
 const pRep = replayPack(promptPack, "ship now", [{ type: "system", subtype: "hook_response", hook_event: "Stop" }]);
 expect(pRep.ruleDivergences.some((d) => d.rule === "pack/prompt-rule")).toBe(true);

 const toolPack = [
  child,
  {
   path: "director.md",
   content: "---\nflow: 1\nstart: tool tool~^edit$\nstate: shadow\n---\n## facts\np: yes\n## sub\nwhen: child=?\nrun: pack/child\nSub.\n## push\nwhen: child=done, p=?\nact: tool~^bash$,command~^git push\\b\nok: => p=yes\nPush.\n## done\nwhen: p=yes\nterminal: done\nDone.\n",
  },
  {
   path: "tool-rule.md",
   content: "---\non: tool\nmatch: tool~^edit$\nwhen: flow:pack/child#verify\ndo: block\nstate: shadow\n---\nChild active on start: tool.\n",
  },
 ];
 const tRep = replayPack(toolPack, "edit code", [
  { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "Edit", input: { file_path: "src/a.ts", new_string: "x" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "ok" }] } },
  { type: "system", subtype: "hook_response", hook_event: "Stop" },
 ]);
 expect(tRep.ruleDivergences.some((d) => d.rule === "pack/tool-rule")).toBe(true);
});

test("replayPack passes last assistant text to on: stop rules, strips UTF-8 BOM in replayResults, and marks unstarted flows done=false", () => {
 const stopRule = {
  path: "stop-claim.md",
  content: "---\non: stop\nmatch: text~All done!\ndo: block\nonce: session\n---\nVerify first.\n",
 };
 const rep = replayPack([stopRule], "work", [
  { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "All done!" }] } },
  { type: "system", subtype: "hook_response", hook_event: "Stop" },
 ]);
 expect(rep.ruleDivergences.some((d) => d.rule === "pack/stop-claim")).toBe(true);

 const repEnd = replayPack([stopRule], "work", [
  { type: "assistant", message: { id: "m1", content: [{ type: "text", text: "All done!" }] } },
 ], { checkStopOnEnd: true });
 expect(repEnd.ruleDivergences.some((d) => d.rule === "pack/stop-claim")).toBe(true);

 // Unstarted flow reports done=false while started=false
 const unstarted = replayPack([{ path: "f.md", content: FLOW }], "unrelated prompt", []);
 expect(unstarted.started).toBe(false);
 expect(unstarted.done).toBe(false);

 // UTF-8 BOM in results.jsonl and run transcript
 const dir = mkdtempSync(join(tmpdir(), "replay-bom-"));
 try {
  mkdirSync(join(dir, "runs"));
  writeFileSync(join(dir, "results.jsonl"), "\uFEFF" + JSON.stringify({ id: "r1", task: "t", arm: "a", rep: 1, pass: true }) + "\n");
  writeFileSync(join(dir, "runs", "r1.jsonl"), "\uFEFF" + JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "All done!" }] } }) + "\n");
  const rs = replayResults([stopRule], "work", dir, () => true, { checkStopOnEnd: true });
  expect(rs).toHaveLength(1);
  expect(rs[0]!.replay.ruleDivergences.some((d) => d.rule === "pack/stop-claim")).toBe(true);
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.each(["tools", "session_tools"])("Claude replay Stop sees live tool lines in %s across model rounds", (field) => {
 const pack = [{ path: "stop-test.md", content: `---\non: stop\nmatch: ${field}~^bash npm test$\ndo: block\nonce: session\nstate: active\n---\nVerify first.\n` }];
 const rep = replayPack(pack, "work", [
  { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "npm test" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] } },
  { type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Done." }] } },
  { type: "system", subtype: "hook_response", hook_event: "Stop" },
 ], { respectShadow: true });
 expect(rep.ruleDivergences.map((d) => d.rule)).toEqual(["pack/stop-test"]);
});

test.each(["block", "ask"])("Claude replay spends once: session only after delivering a %s", (action) => {
 const events = ["c1", "c2"].map((id) => ({
  type: "assistant", message: { id, content: [{ type: "tool_use", id, name: "Bash", input: { command: "npm test" } }] },
 }));
 const rule = (path: string, once = "", state = "active") => ({
  path, content: `---\non: tool\nmatch: command~^npm test$\ndo: ${action}\nstate: ${state}\n${once}---\nVerify first.\n`,
 });
 const replay = (...pack: PackArtifact[]) => replayPack(pack, "work", events, { respectShadow: true }).ruleDivergences
  .map((d) => [d.rule, d.action, d.index]);
 const once = rule("guard.md", "once: session\n");
 const shadow = rule("shadow.md", "once: session\n", "shadow");
 expect(replay(shadow, once)).toEqual([["pack/guard", action, 1]]);
 expect(replay(rule("guard.md"))).toEqual([["pack/guard", action, 1], ["pack/guard", action, 2]]);
 expect(replay(once, rule("fallback.md", "once: session\n"))).toEqual([["pack/guard", action, 1], ["pack/fallback", action, 2]]);
});

test("a once-session inject spends only on delivery and still fires in shadow afterward", () => {
 const pack = loadPackArtifacts([
  { path: "guard.md", content: "---\non: tool\nmatch: command~^npm test$\ndo: block\nonce: session\n---\nVerify first.\n" },
  { path: "hint.md", content: "---\non: tool\nmatch: command~^npm test$\ndo: inject\nonce: session\n---\nRun focused tests.\n" },
  { path: "ongoing.md", content: "---\non: tool\nmatch: command~^npm test$\ndo: inject\n---\nCheck the output.\n" },
 ]);
 const evaluate = createReplayRuleEvaluator(pack.reflexes, true);
 const call = () => evaluate({ event: "tool", fields: { command: "npm test" } }, []);
 const first = call();
 expect(first?.block?.reflex.id).toBe("guard");
 expect(first?.inject).toEqual([]);
 expect(call()?.inject.map((f) => f.reflex.id)).toEqual(["hint", "ongoing"]);
 const after = call();
 expect(after?.inject.map((f) => f.reflex.id)).toEqual(["ongoing"]);
 expect(after?.fired.map((f) => [f.reflex.id, f.shadow])).toEqual([["guard", true], ["hint", true], ["ongoing", false]]);
});
