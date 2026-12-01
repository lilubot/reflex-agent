import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, expect, test } from "bun:test";
import type { LogRow, Reflex } from "../../src/types.ts";
import { headroom, report } from "../../scripts/headroom.ts";

// Temp dirs only: the CLI test never reads ~/.reflex.
const script = resolve(dirname(import.meta.path), "..", "..", "scripts", "headroom.ts");
const root = mkdtempSync(join(tmpdir(), "headroom-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const pat = (name: string, source: string, flags = "i"): Reflex => ({
 id: name,
 path: `${name}.md`,
 scope: "harness",
 on: "result",
 match: { kind: "regex", field: "text", regex: new RegExp(source, flags), source },
 do: "inject",
 state: "shadow",
 when: [],
 once: "session",
 body: "hint",
 hash: "h",
});

const tool = (ts: number, call: string, session: string, name = "edit"): LogRow =>
 ({ ts, kind: "tool", tool: name, call, session });
const result = (ts: number, call: string, session: string, text: string, error = true, name = "edit"): LogRow =>
 ({ ts, kind: "result", tool: name, error, text, call, session });

/** One session whose second same-tool error was issued after the first result returned. */
const reachable = (session: string, text = "boom"): LogRow[] => [
 tool(1, `${session}-a`, session),
 result(2, `${session}-a`, session, text),
 tool(3, `${session}-b`, session),
 result(4, `${session}-b`, session, text),
];

test("a retry issued after the first matching result is reachable; one issued before is same-batch", async () => {
 const rows: LogRow[] = [
  tool(1, "a", "s"),
  tool(2, "b", "s"), // same batch: issued before either result returned
  result(3, "a", "s", "boom"),
  result(4, "b", "s", "boom"),
  tool(5, "c", "s"),
  result(6, "c", "s", "boom"),
  tool(7, "d", "s", "bash"),
  result(8, "d", "s", "boom", true, "bash"), // other tool: not this hint's retry
  result(9, "e", "s", "boom", false), // success is not an error result
  result(10, "f", "s", "other"),
  { ts: 11, kind: "result", tool: "edit", error: true, text: "boom" }, // no session
 ];
 const [stat] = (await headroom(rows, [pat("boom", "boom")]));
 expect(stat).toEqual({
  name: "boom",
  sessions: 1,
  repeats: 2,
  reachable: 1,
  sameBatch: 1,
  reachableSessions: 1,
  verdict: "skip",
 });
});

test("a call issued at the result's timestamp is same-batch; a later index at that timestamp is reachable", async () => {
 const sameMs: LogRow[] = [
  tool(5, "a", "s"),
  tool(5, "b", "s"), // logged before the anchor result, same ms
  result(5, "a", "s", "boom"),
  result(6, "b", "s", "boom"),
 ];
 expect((await headroom(sameMs, [pat("boom", "boom")]))[0]).toMatchObject({ repeats: 1, reachable: 0, sameBatch: 1 });
 const after: LogRow[] = [
  tool(5, "a", "s"),
  result(5, "a", "s", "boom"),
  tool(5, "c", "s"), // same ms, but logged after the result returned
  result(6, "c", "s", "boom"),
 ];
 expect((await headroom(after, [pat("boom", "boom")]))[0]).toMatchObject({ reachable: 1, sameBatch: 0 });
});

test("a repeat with no joined call counts as neither reachable nor same-batch", async () => {
 const rows: LogRow[] = [
  tool(1, "a", "s"),
  result(2, "a", "s", "boom"),
  result(4, "missing", "s", "boom"),
 ];
 expect((await headroom(rows, [pat("boom", "boom")]))[0]).toMatchObject({ repeats: 1, reachable: 0, sameBatch: 0, verdict: "skip" });
});

test("verdict is lab at 5 sessions with a reachable repeat, skip below, retire if nothing matches", async () => {
 const five = ["s1", "s2", "s3", "s4", "s5"].flatMap((s) => reachable(s));
 const four = ["s1", "s2", "s3", "s4"].flatMap((s) => reachable(s));
 expect((await headroom(five, [pat("boom", "boom")]))[0]?.verdict).toBe("lab");
 expect((await headroom(four, [pat("boom", "boom")]))[0]?.verdict).toBe("skip");
 expect((await headroom(five, [pat("gone", "nope")]))[0]).toMatchObject({ sessions: 0, verdict: "retire" });
});
test("the table sorts by reachable repeats, and the regex is used as given", async () => {
 const rows = [...reachable("s", "BOOM"), ...reachable("t", "BOOM once"), tool(1, "a", "u"), result(2, "a", "u", "BOOM")];
 const stats = (await headroom(rows, [pat("few", "once"), pat("more", "BOOM"), pat("none", "zzz")]));
 // flags are the caller's: a case-sensitive pattern does not match BOOM
 expect((await headroom(rows, [pat("lower", "boom", "")]))[0]?.sessions).toBe(0);
 expect(stats.map((s) => s.name)).toEqual(["more", "few", "none"]);
 expect(stats[0]).toMatchObject({ reachable: 2, verdict: "skip" });
 expect(stats[1]).toMatchObject({ reachable: 1, verdict: "skip" });
 expect(report(stats)).toContain("retire 1");
 expect(report(stats)).toContain("reachable-sessions");
});

test("CLI parses learned rules and scores a temp log, never the real home", () => {
 const dir = join(root, "cli");
 const rules = join(dir, "rules");
 const log = join(dir, "log");
 mkdirSync(rules, { recursive: true });
 mkdirSync(log);
 writeFileSync(join(rules, "boom.md"), [
  "---",
  "on: result",
  "match: text~Operation timed out",
  "do: inject",
  "once: session",
  "state: shadow",
  "---",
  "",
  "scope the find.",
  "",
 ].join("\n"));
 const lines = reachable("s", "operation timed out").map((r) => JSON.stringify(r));
 writeFileSync(join(log, "p.jsonl"), `${lines.join("\n")}\n`);
 const run = (...args: string[]) => spawnSync(process.execPath, [script, "--log", log, ...args], { encoding: "utf8" });
 const ruled = run("--rules", rules);
 expect(ruled.status).toBe(0);
 expect(ruled.stdout).toContain("boom");
 expect(ruled.stdout).toContain("skip");
 const matched = run("--match", "timed out");
 expect(matched.status).toBe(0);
 expect(matched.stdout).toContain("timed out");
 expect(matched.stdout).toContain("skip");
}, 20_000);

test("a bare result regex and an explicit text field both score", () => {
 const dir = join(root, "f1-field");
 const log = join(dir, "log");
 const ok = join(dir, "ok-rules");
 mkdirSync(log, { recursive: true });
 mkdirSync(ok, { recursive: true });
 writeFileSync(join(log, "p.jsonl"), `${reachable("s").map((r) => JSON.stringify(r)).join("\n")}\n`);
 writeFileSync(join(ok, "bare.md"), ["---", "on: result", "match: boom", "do: inject", "once: session", "state: shadow", "---", "", "scope the find.", ""].join("\n"));
 writeFileSync(join(ok, "texty.md"), ["---", "on: result", "match: text~boom", "do: inject", "once: session", "state: shadow", "---", "", "scope the find.", ""].join("\n"));
 const scored = spawnSync(process.execPath, [script, "--rules", ok, "--log", log], { encoding: "utf8" });
 expect(scored.status).toBe(0);
 expect(scored.stdout).toContain("bare");
 expect(scored.stdout).toContain("texty");
 expect(scored.stdout).toContain("skip 2");
}, 20_000);

test("one writer session id in five project logs is five sessions", () => {
 const dir = join(root, "f2");
 const log = join(dir, "log");
 mkdirSync(log, { recursive: true });
 const lines = reachable("s").map((r) => JSON.stringify(r)).join("\n");
 for (const name of ["a", "b", "c", "d", "e"]) writeFileSync(join(log, `${name}.jsonl`), `${lines}\n`);
 const r = spawnSync(process.execPath, [script, "--log", log, "--match", "boom"], { encoding: "utf8" });
 expect(r.status).toBe(0);
 expect(r.stdout).toMatch(/^boom\s+5/m);
 expect(r.stdout).toContain("lab 1");
}, 20_000);

test("the default log dir honors REFLEX_HOME, and an explicit --log still wins", () => {
 const dir = join(root, "f3");
 const home = join(dir, "home");
 const empty = join(dir, "empty-home");
 mkdirSync(join(home, "log"), { recursive: true });
 mkdirSync(empty, { recursive: true });
 writeFileSync(join(home, "log", "p.jsonl"), `${reachable("s").map((r) => JSON.stringify(r)).join("\n")}\n`);
 const other = join(dir, "other-log");
 mkdirSync(other, { recursive: true });
 writeFileSync(join(other, "q.jsonl"), `${reachable("s", "quiet").map((r) => JSON.stringify(r)).join("\n")}\n`);
 const env = { ...process.env, REFLEX_HOME: home, HOME: empty, USERPROFILE: empty };
 const viaHome = spawnSync(process.execPath, [script, "--match", "boom"], { encoding: "utf8", env });
 expect(viaHome.status).toBe(0);
 expect(viaHome.stdout).toMatch(/^boom\s+1/m);
 const viaFlag = spawnSync(process.execPath, [script, "--log", other, "--match", "boom"], { encoding: "utf8", env });
 expect(viaFlag.status).toBe(0);
 expect(viaFlag.stdout).toContain("retire 1");
}, 20_000);

const linesOf = (rows: LogRow[]): string => `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;

test("an on: tool command matcher scores tool rows, not result text", () => {
 const dir = join(root, "on-tool");
 const rules = join(dir, "rules");
 const log = join(dir, "log");
 mkdirSync(rules, { recursive: true });
 mkdirSync(log, { recursive: true });
 writeFileSync(join(rules, "rm.md"), [
  "---",
  "on: tool",
  "match: command~rm -rf",
  "do: inject",
  "once: session",
  "state: shadow",
  "---",
  "",
  "do not rm -rf.",
  "",
 ].join("\n"));
 const rows: LogRow[] = [
  { ts: 1, kind: "tool", tool: "bash", command: "rm -rf /tmp/x", call: "a", session: "s" },
  { ts: 2, kind: "tool", tool: "bash", command: "rm -rf /tmp/y", call: "b", session: "s" },
  { ts: 3, kind: "result", tool: "bash", error: true, text: "denied", call: "a", session: "s" },
  { ts: 4, kind: "result", tool: "bash", error: true, text: "denied", call: "b", session: "s" },
  { ts: 5, kind: "tool", tool: "bash", command: "rm -rf /tmp/z", call: "c", session: "s" },
  { ts: 6, kind: "result", tool: "bash", error: true, text: "rm -rf leaked into text", call: "d", session: "s" },
 ];
 writeFileSync(join(log, "p.jsonl"), linesOf(rows));
 const r = spawnSync(process.execPath, [script, "--rules", rules, "--log", log], { encoding: "utf8" });
 expect(r.status).toBe(0);
 expect(r.stdout).toContain("rm");
 expect(r.stdout).toMatch(/^rm\s+1\s+2\s+1\s+1/m);
}, 20_000);

test("an on: result rule matches its field, not raw error text", () => {
 const dir = join(root, "field");
 const rules = join(dir, "rules");
 const log = join(dir, "log");
 mkdirSync(rules, { recursive: true });
 mkdirSync(log, { recursive: true });
 writeFileSync(join(rules, "edit-tool.md"), [
  "---",
  "on: result",
  "match: tool~^edit$",
  "do: inject",
  "once: session",
  "state: shadow",
  "---",
  "",
  "edit failed.",
  "",
 ].join("\n"));
 const rows: LogRow[] = [
  tool(1, "a", "s"),
  result(2, "a", "s", "boom"),
  tool(3, "b", "s", "bash"),
  result(4, "b", "s", "edit failed", true, "bash"),
 ];
 writeFileSync(join(log, "p.jsonl"), linesOf(rows));
 const r = spawnSync(process.execPath, [script, "--rules", rules, "--log", log], { encoding: "utf8" });
 expect(r.status).toBe(0);
 expect(r.stdout).toMatch(/^edit-tool\s+1\s+0\s+0/m);
}, 20_000);

test("a torn log line fails closed the way readPool does", () => {
 const dir = join(root, "torn");
 const log = join(dir, "log");
 mkdirSync(log, { recursive: true });
 writeFileSync(join(log, "p.jsonl"), `${linesOf(reachable("s"))}{not json}\n`);
 const r = spawnSync(process.execPath, [script, "--log", log, "--match", "boom"], { encoding: "utf8" });
 expect(r.status).toBe(1);
 expect(r.stdout).toContain("invalid");
}, 20_000);

test("session-less rows are one legacy session per project log", () => {
 const dir = join(root, "legacy");
 const log = join(dir, "log");
 mkdirSync(log, { recursive: true });
 const pair: LogRow[] = [
  { ts: 1, kind: "tool", tool: "edit", call: "a" },
  { ts: 2, kind: "result", tool: "edit", error: true, text: "boom", call: "a" },
  { ts: 3, kind: "tool", tool: "edit", call: "b" },
  { ts: 4, kind: "result", tool: "edit", error: true, text: "boom", call: "b" },
 ];
 writeFileSync(join(log, "a.jsonl"), linesOf(pair));
 writeFileSync(join(log, "b.jsonl"), linesOf(pair));
 const r = spawnSync(process.execPath, [script, "--log", log, "--match", "boom"], { encoding: "utf8" });
 expect(r.status).toBe(0);
 expect(r.stdout).toMatch(/^boom\s+2\s+2\s+2/m);
}, 20_000);

const ruleFile = (on: string, match: string): string =>
 ["---", `on: ${on}`, `match: ${match}`, "do: inject", "once: session", "state: shadow", "---", "", "hint.", ""].join("\n");

test("a missing --log directory fails closed instead of reporting retire", () => {
 const dir = join(root, "f1-missing");
 const rules = join(dir, "rules");
 mkdirSync(rules, { recursive: true });
 writeFileSync(join(rules, "boom.md"), ruleFile("result", "boom"));
 const missing = join(dir, "no-such-log");
 const withRules = spawnSync(process.execPath, [script, "--rules", rules, "--log", missing], { encoding: "utf8" });
 expect(withRules.status).toBe(1);
 expect(withRules.stdout).toContain("headroom: log directory unreadable");
 expect(withRules.stdout).toContain(missing);
 const withMatch = spawnSync(process.execPath, [script, "--match", "boom", "--log", missing], { encoding: "utf8" });
 expect(withMatch.status).toBe(1);
 expect(withMatch.stdout).toContain("log directory unreadable");
}, 20_000);

test("an empty --log directory fails closed; a populated one still scores", () => {
 const dir = join(root, "f1-empty");
 const log = join(dir, "log");
 mkdirSync(log, { recursive: true });
 const empty = spawnSync(process.execPath, [script, "--match", "boom", "--log", log], { encoding: "utf8" });
 expect(empty.status).toBe(1);
 expect(empty.stdout).toContain("headroom: no project logs");
 expect(empty.stdout).toContain(log);
 writeFileSync(join(log, "p.jsonl"), linesOf(reachable("s")));
 const scored = spawnSync(process.execPath, [script, "--match", "boom", "--log", log], { encoding: "utf8" });
 expect(scored.status).toBe(0);
 expect(scored.stdout).toMatch(/^boom\s+1\s+/m);
}, 20_000);

test("two rules sharing an id are scored independently", async () => {
 const rows = ["s1", "s2", "s3", "s4", "s5"].flatMap((s) => reachable(s));
 const [alone] = (await headroom(rows, [pat("boom", "boom")]));
 const two = (await headroom(rows, [pat("boom", "boom"), pat("boom", "boom")]));
 expect(two.length).toBe(2);
 expect(two[0]).toEqual(alone);
 expect(two[1]).toEqual(alone);
});

test("a rule file and --match with the same id each score their own hits", () => {
 const dir = join(root, "f2-collision");
 const rules = join(dir, "rules");
 const log = join(dir, "log");
 mkdirSync(rules, { recursive: true });
 mkdirSync(log, { recursive: true });
 writeFileSync(join(rules, "boom.md"), ruleFile("result", "boom"));
 writeFileSync(join(log, "p.jsonl"), linesOf(["a", "b", "c", "d", "e", "f"].flatMap((s) => reachable(s))));
 const r = spawnSync(process.execPath, [script, "--rules", rules, "--match", "boom", "--log", log], { encoding: "utf8" });
 expect(r.status).toBe(0);
 const rows = r.stdout.split("\n").filter((l) => l.startsWith("boom"));
 expect(rows.length).toBe(2);
 for (const row of rows) expect(row).toMatch(/^boom\s+6\s+6\s+6\s+0\s+6\s+lab\s*$/);
 expect(r.stdout).toContain("retire 0");
}, 20_000);

test("rules headroom cannot observe are unscorable, not retire", () => {
 const dir = join(root, "f3-unscorable");
 const rules = join(dir, "rules");
 const log = join(dir, "log");
 mkdirSync(rules, { recursive: true });
 mkdirSync(log, { recursive: true });
 writeFileSync(join(rules, "c.md"), ruleFile("tool", "content~secret"));
 writeFileSync(join(rules, "p.md"), ruleFile("prompt", "hello"));
 writeFileSync(join(rules, "s.md"), ruleFile("stop", "done"));
 writeFileSync(join(rules, "r.md"), ruleFile("result", "path~x"));
 writeFileSync(join(rules, "boom.md"), ruleFile("result", "boom"));
 writeFileSync(join(log, "p.jsonl"), linesOf(reachable("s")));
 const r = spawnSync(process.execPath, [script, "--rules", rules, "--log", log], { encoding: "utf8" });
 expect(r.status).toBe(0);
 for (const name of ["c", "p", "s", "r"]) expect(r.stdout).toMatch(new RegExp(`^${name}\\s+0\\s+0\\s+0\\s+0\\s+0\\s+unscorable`, "m"));
 expect(r.stdout).toMatch(/^boom\s+1\s+/m);
 expect(r.stdout).toContain("unscorable 4");
 expect(r.stdout).toContain("retire 0");
}, 20_000);

test("headroom() marks an unobservable rule unscorable", async () => {
 const promptRule: Reflex = { ...pat("p", "hello"), on: "prompt" };
 const stats = (await headroom(reachable("s"), [promptRule, pat("boom", "boom")]));
 expect(stats.find((s) => s.name === "p")?.verdict).toBe("unscorable");
 expect(stats.find((s) => s.name === "boom")?.verdict).toBe("skip");
});

test.each(["content", "new_string", "new_source"])("postmerge omitted tool %s cannot become local-judge retirement evidence", async (arg) => {
 const rule: Reflex = { ...pat("content-check", ""), on: "tool", match: { kind: "llm", predicate: "The tool writes a password." } };
 let calls = 0;
 const options = { judge: async () => { calls++; return { match: false, model: "local/test" }; } };
 const missing: LogRow = { ts: 1, kind: "tool", session: "s", call: "c", tool: "write", path: "notes.txt", args: ["path", arg] };
 expect((await headroom([missing], [rule], options))[0]).toMatchObject({ verdict: "unscorable", sessions: 0, reachable: 0 });
 expect(calls).toBe(0);
 const complete: LogRow = { ts: 2, kind: "tool", session: "s", call: "b", tool: "bash", command: "pwd", args: ["command"] };
 expect((await headroom([complete], [rule], options))[0]?.verdict).toBe("retire");
 expect(calls).toBe(1);
});

test("observable match fields stay scoreable: tool path~ and result error~", () => {
 const dir = join(root, "f3-observable");
 const rules = join(dir, "rules");
 const log = join(dir, "log");
 mkdirSync(rules, { recursive: true });
 mkdirSync(log, { recursive: true });
 writeFileSync(join(rules, "p.md"), ruleFile("tool", "path~/tmp/x"));
 writeFileSync(join(rules, "e.md"), ruleFile("result", "error~1"));
 const rows: LogRow[] = [
  { ts: 1, kind: "tool", tool: "edit", path: "/tmp/x/a", call: "a", session: "s" },
  { ts: 2, kind: "result", tool: "edit", error: true, text: "nope", call: "a", session: "s" },
  { ts: 3, kind: "tool", tool: "edit", path: "/tmp/x/b", call: "b", session: "s" },
  { ts: 4, kind: "result", tool: "edit", error: true, text: "nope", call: "b", session: "s" },
 ];
 writeFileSync(join(log, "p.jsonl"), linesOf(rows));
 const r = spawnSync(process.execPath, [script, "--rules", rules, "--log", log], { encoding: "utf8" });
 expect(r.status).toBe(0);
 expect(r.stdout).toMatch(/^p\s+1\s+1\s+1\s+0\s+1\s+skip/m);
 expect(r.stdout).toMatch(/^e\s+1\s+1\s+1\s+0\s+1\s+skip/m);
 expect(r.stdout).toContain("retire 0");
}, 20_000);
