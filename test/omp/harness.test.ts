import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import extension from "../../src/omp";
import { parseReflex, projectKey, sha256 } from "../../src/core";
import { openLog } from "../../src/loop/log";
import { identityDigest, renderLearned } from "../../src/loop/learn";
import { trustHashes } from "../../src/loop/trust";
import { makePi } from "./fake-host";

const temps: string[] = [];
const originalHome = process.env.REFLEX_HOME;
afterEach(() => { if (originalHome === undefined) delete process.env.REFLEX_HOME; else process.env.REFLEX_HOME = originalHome; for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "reflex-omp-harness-")); temps.push(dir); return dir; };
const put = (path: string, value: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value); };
const ruleContent = renderLearned({ on: "result", field: "text", source: "Error: missing", body: "Use the supported API.", ts: 1, tool: "bash", sig: "missing" }, "_harness");
const setup = () => { const home = temp(), root = temp(); process.env.REFLEX_HOME = home; put(join(home, "config.json"), JSON.stringify({ holdout: 0, autonomy: "review" })); return { home, root }; };
const episode = (session: string, root: string) => [
 { ts: 1, kind: "tool" as const, tool: "bash", command: "uv inspect.py", call: "same", session, root },
 { ts: 2, kind: "result" as const, tool: "bash", text: "Error: missing", error: true, call: "same", session, root },
];

test("OMP harness result delivery is failure-only, session-once and lane-less across roots", async () => {
 const { home, root } = setup();
 put(join(home, "learned", "_harness", "lesson.md"), ruleContent.replace("state: shadow", "state: active"));
 for (const cwd of [root, temp()]) {
  const host = makePi(cwd); extension(host.pi); await host.emit("session_start", {});
  const result = (error: boolean) => host.emit("tool_result", { toolName: "bash", toolCallId: "one", isError: error, content: [{ text: "Error: missing" }] });
  expect(await result(false)).toBeUndefined();
  expect(await result(true)).toEqual({ additionalContext: "Use the supported API." });
  expect(await result(true)).toBeUndefined();
 }
});

test("review reports pooled arm recovery samples even without proposals", async () => {
 const { home, root } = setup();
 put(join(home, "learned", "_harness", "lesson.md"), ruleContent);
 const host = makePi(root); extension(host.pi); await host.emit("session_start", {});
 await host.command()!.handler("review", host.ctx);
 expect(host.notifies.join("\n")).toContain("harness outcomes (pooled");
 expect(host.notifies.join("\n")).toContain("with hint 0/0, without 0/0");
 expect(host.notifies.join("\n")).toContain("no proposals");
});

test("distill harness uses pooled clusters and validates the _harness answer through review", async () => {
 const { home, root } = setup();
 for (const project of ["alpha", "beta"]) for (const row of episode("same", `/${project}`)) openLog(home, project).append(row);
 const host = makePi(root);
 const prompts: string[] = [];
 Object.assign(host.pi, { sendUserMessage: (value: string) => { prompts.push(value); } });
 extension(host.pi); await host.emit("session_start", {});
 await host.command()!.handler("distill harness", host.ctx);
 expect(prompts).toHaveLength(1);
 expect(prompts[0]).toContain(join(home, "distill", "_harness.json"));
 expect(prompts[0]).toContain("pooled");
 const cluster = /## ([a-f0-9]{12})/.exec(prompts[0]!)![1]!;
 put(join(home, "distill", "_harness.json"), JSON.stringify([{ cluster, on: "result", match: "Error: missing", body: "Use the supported API." }]));
 host.ctx.hasUI = false;
 await host.command()!.handler("review", host.ctx);
 expect(host.notifies.join("\n")).toContain(join(home, "learned", "_harness"));
 expect(host.notifies.join("\n")).toContain("distilled:");
 // The broad regex matches success output in a different project: validation must use the pool.
 openLog(home, "gamma").append({ ts: 3, kind: "result", tool: "bash", text: "Error: missing (quoted)", error: false, session: "third", root: "/gamma" });
 await host.command()!.handler("review", host.ctx);
 expect(host.notifies.join("\n")).toContain("regex also matches success output");
 expect(readFileSync(join(home, "log", `${projectKey(root)}.jsonl`), "utf8")).not.toContain("Error: missing");
});

test("incomplete pool blocks harness distill and displays the reason", async () => {
 const { home, root } = setup();
 for (const project of ["alpha", "beta"]) for (const row of episode("same", `/${project}`)) openLog(home, project).append(row);
 put(join(home, "log", "bad.jsonl"), "{truncated\n");
 const host = makePi(root); const prompts: string[] = [];
 Object.assign(host.pi, { sendUserMessage: (value: string) => { prompts.push(value); } });
 extension(host.pi); await host.emit("session_start", {});
 await host.command()!.handler("distill harness", host.ctx);
 expect(prompts).toEqual([]);
 expect(host.notifies.join("\n")).toContain("incomplete");
});

test("learn auto-promotes pooled harness lessons without project trust writes", async () => {
 const { home, root } = setup(), path = join(home, "learned", "_harness", "lesson.md");
 put(path, ruleContent);
 put(join(home, "config.json"), JSON.stringify({ autonomy: "auto", learnedWrites: "auto", promoteAfter: 2 }));
 for (const project of ["alpha", "beta"]) openLog(home, project).append({
  ts: Date.now(), kind: "fired", reflex: "lesson", hash: sha256(ruleContent), event: "result",
  action: "inject", shadow: true, delivered: false, snippet: "Use the supported API.", session: "same",
 });
 const host = makePi(root); extension(host.pi); await host.emit("session_start", {});
 await host.command()!.handler("learn", host.ctx);
 expect(readFileSync(path, "utf8")).toContain("state: active");
 expect(existsSync(join(home, "trust.json"))).toBe(false);
 expect(host.notifies.join("\n")).toContain("applied promote");
});

test("learn writes pooled verdict tombstones only to the invoking project log", async () => {
 const { home, root } = setup(), path = join(home, "learned", "_harness", "lesson.md");
 const active = ruleContent.replace("state: shadow", "state: active");
 put(path, active);
 put(join(home, "config.json"), JSON.stringify({ autonomy: "auto", outcomeMinSamples: 1 }));
 for (const project of ["alpha", "beta"]) {
  const log = openLog(home, project);
  for (const arm of ["treated", "control"]) {
   for (const row of episode(arm, `/${project}`)) log.append(row);
   log.append({
    ts: 3, kind: "fired", reflex: "lesson", hash: sha256(active), event: "result", action: "inject",
    shadow: arm === "control", delivered: arm === "treated", holdout: arm === "control", snippet: "Use the supported API.",
    session: arm, call: "same", root: `/${project}`
   });
   if (arm === "treated") {
    log.append({ ts: 4, kind: "tool", tool: "bash", command: "uv inspect.py", call: "retry", session: arm, root: `/${project}` });
    log.append({ ts: 5, kind: "result", tool: "bash", text: "Error: missing", error: true, call: "retry", session: arm, root: `/${project}` });
   }
   if (arm === "control") {
    log.append({ ts: 4, kind: "tool", tool: "bash", command: "uv inspect.py --supported", call: "retry", session: arm, root: `/${project}` });
    log.append({ ts: 5, kind: "result", tool: "bash", text: "ok", error: false, call: "retry", session: arm, root: `/${project}` });
   }
  }
 }
 const host = makePi(root); extension(host.pi); await host.emit("session_start", {});
 await host.command()!.handler("learn", host.ctx);
 expect(existsSync(path)).toBe(false);
 const invoking = openLog(home, projectKey(root)).read();
 expect(invoking.filter((row) => row.kind === "verdict")).toHaveLength(1);
 expect(invoking.find((row) => row.kind === "verdict")).toMatchObject({ root });
 for (const project of ["alpha", "beta"]) expect(openLog(home, project).read().some((row) => row.kind === "verdict")).toBe(false);
 expect(readFileSync(join(home, "log", `${projectKey(root)}.jsonl`), "utf8")).not.toContain("Error: missing");
});

test("OMP suppresses a renamed new-hash active harness identity rejected in another project but retains its delete review", async () => {
 const { home, root } = setup();
 const path = join(home, "learned", "_harness", "renamed.md");
 const active = ruleContent.replace("state: shadow", "state: active").replace("1970-01-01", "2026-10-18");
 put(path, active);
 const rule = parseReflex(active, path, "harness");
 if ("message" in rule) throw new Error(rule.message);
 const host = makePi(root, { hasUI: false }); extension(host.pi); await host.emit("session_start", {});
 // The foreign verdict lands after this binding loaded: tool delivery must consult the pool.
 openLog(home, "foreign").append({
  ts: 3, kind: "verdict", reflex: "old-name", hash: sha256(ruleContent),
  identity: identityDigest(rule), reason: "outcome: rejected elsewhere", session: "foreign", root: "/foreign"
 });
 expect(await host.emit("tool_result", { toolName: "bash", toolCallId: "one", isError: true, content: [{ text: "Error: missing" }] })).toBeUndefined();
 await host.command()!.handler("review", host.ctx);
 expect(host.notifies.join("\n")).toContain("delete renamed");
 expect(host.notifies.join("\n")).toContain("already rejected");
 expect(existsSync(path)).toBe(true);
});

test("OMP incomplete pooled evidence suppresses only harness playback, not trusted project injections", async () => {
 const { home, root } = setup();
 put(join(home, "learned", "_harness", "lesson.md"), ruleContent.replace("state: shadow", "state: active"));
 const projectRule = "---\non: result\nmatch: Error: missing\ndo: inject\nonce: session\n---\nProject stays armed.\n";
 put(join(root, ".reflex", "project.md"), projectRule);
 trustHashes(home, [sha256(projectRule)]);
 const host = makePi(root); extension(host.pi); await host.emit("session_start", {});
 put(join(home, "log", "foreign.jsonl"), "{torn\n");
 expect(await host.emit("tool_result", { toolName: "bash", toolCallId: "one", isError: true, content: [{ text: "Error: missing" }] }))
  .toEqual({ additionalContext: "Project stays armed." });
 expect(host.notifies.join("\n")).toContain("harness delivery disabled");
});
