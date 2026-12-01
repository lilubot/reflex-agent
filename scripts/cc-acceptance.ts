// Claude Code host acceptance: drives real `claude -p` sessions with the reflex-cc hooks installed,
// then checks the shared log, the hook answers and the session's answers. It tests that the hooks
// are wired and act, not how well a model uses them, so a cheap model is the default.
//
//   bun scripts/cc-acceptance.ts [--model claude-haiku-5-5] [--only id,id] [--jobs 4] [--repeat 1] [--out dir] [--keep]
//
// Needs `pnpm build` (dist/reflex-cc.js), node and an authenticated `claude` CLI on PATH. Every
// scenario run gets its own temp REFLEX_HOME and git project; the real ~/.reflex is never touched.
// Scenarios run `--jobs` at a time; `--repeat n` runs each n times to expose flaky ones.
// Exit code 0 only when every selected run passes. Results: <out>/results.json, and per run
// <out>/<id>[.<n>].jsonl (stream-json with hook events, all turns) and .log.jsonl (Reflex log rows).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runProcess } from "./smoke-process.mjs";

type Row = Record<string, unknown> & { kind: string };
// stream-json events are Claude Code's external payload, read loosely by the checks
type Event = Record<string, any>;
interface Run {
 rows: Row[];
 /** final answer of the last turn */
 result: string;
 /** final answer of every turn, in order */
 results: string[];
 /** stream-json events of every turn, in order */
 events: Event[];
 home: string;
 project: string;
 sessionId: string;
 cost: number;
 /** calls the approver MCP tool answered (scenarios with `approve`) */
 approvals: Event[];
}
interface Scenario {
 id: string;
 what: string;
 /** user-scope rules (`<home>/<name>`), auto-trusted */
 user?: Record<string, string>;
 /** project rules (`<project>/.reflex/<name>`) */
 project?: Record<string, string>;
 /** run `reflex-cc trust` in the project before the session (default true when project rules exist) */
 trust?: boolean;
 packs?: string[];
 /** files written into the project before the initial commit */
 files?: Record<string, string>;
 env?: Record<string, string>;
 /** --allowedTools (default Bash) */
 allowed?: string;
 /** a nonzero claude exit is expected (a blocked prompt ends the session without a model turn) */
 allowNonZeroExit?: boolean;
 /** REFLEX_HOME directory name inside the run dir (default `home`): exercises quoting of the hooks command */
 homeName?: string;
 /** answer permission prompts (a PreToolUse `ask`) with an MCP tool that always allows */
 approve?: boolean;
 /** extra setup once home and project exist, before the session */
 before?: (ctx: { home: string; project: string }) => void;
 prompt: string;
 /** later prompts, each run as `claude -p --resume <session>` (a resumed session) */
 turns?: string[];
 /** checks; each returns undefined on pass or a failure message */
 checks: ((r: Run) => string | undefined)[];
}

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE = join(REPO, "dist", "reflex-cc.js");

/** JSONL text to objects; blank and torn lines are skipped. */
// any: log rows, stream-json events and approvals are external JSON the checks read loosely
const parseJsonl = (text: string): any[] =>
 text.split("\n").flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });

const rule = (fm: Record<string, string>, body: string): string =>
 `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join("\n")}\n---\n\n${body}\n`;

// --- check helpers -----------------------------------------------------------------------------
const rowsOf = (r: Run, kind: string, where: Record<string, unknown> = {}): Row[] =>
 r.rows.filter((x) => x.kind === kind && Object.entries(where).every(([k, v]) => x[k] === v));
const fired = (r: Run, id: string): Row[] =>
 rowsOf(r, "fired").filter((x) => x.reflex === id);
const expect = (ok: boolean, msg: string): string | undefined => (ok ? undefined : msg);
const firedWith = (id: string, event: string, action: string, delivered = true) => (r: Run) => {
 const f = fired(r, id);
 return expect(f.some((x) => x.event === event && x.action === action && x.delivered === delivered),
  `expected fired ${id} event=${event} action=${action} delivered=${delivered}; got ${JSON.stringify(f.map((x) => [x.event, x.action, x.delivered]))}`);
};
const notFired = (id: string, delivered = true) => (r: Run) =>
 expect(!fired(r, id).some((x) => x.delivered === delivered), `expected no delivered fire of ${id}; got ${JSON.stringify(fired(r, id))}`);
const resultHas = (re: RegExp) => (r: Run) => expect(re.test(r.result), `answer does not match ${re}: ${JSON.stringify(r.result.slice(0, 300))}`);
const sessionRow = (r: Run) => {
 const s = rowsOf(r, "session");
 const [row] = s;
 return expect(s.length === 1 && row?.host === "claude-code" && typeof row.session === "string" && typeof row.root === "string",
  `expected one claude-code session row; got ${JSON.stringify(s)}`);
};
const endRow = (r: Run) => {
 const e = rowsOf(r, "end");
 return expect(e.length === 1 && typeof e[0]?.journalEntries === "number", `expected one end row with journalEntries; got ${JSON.stringify(e)}`);
};
const toolRow = (tool: string, re: RegExp) => (r: Run) =>
 expect(rowsOf(r, "tool", { tool }).some((x) => re.test(String(x.command ?? x.path ?? ""))),
  `expected a ${tool} tool row matching ${re}; got ${JSON.stringify(rowsOf(r, "tool").map((x) => [x.tool, x.command ?? x.path]))}`);
const noOverride = (r: Run) => expect(rowsOf(r, "override").length === 0, `expected no override row; got ${JSON.stringify(rowsOf(r, "override"))}`);
const hookOutputHas = (event: string, re: RegExp) => (r: Run) => {
 const outs = r.events.filter((e) => e.type === "system" && e.subtype === "hook_response" && e.hook_event === event).map((e) => String(e.stdout ?? e.output ?? ""));
 return expect(outs.some((o) => re.test(o)), `expected a ${event} hook answer matching ${re}; got ${JSON.stringify(outs).slice(0, 400)}`);
};

/** Assistant messages (model responses) that made a Bash call whose command matches `re`. */
const responsesCalling = (r: Run, re: RegExp): number => {
 const ids = new Set<string>();
 for (const e of r.events) {
  if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
  if (e.message.content.some((c: Event) => c.type === "tool_use" && c.name === "Bash" && re.test(String(c.input?.command ?? "")))) ids.add(String(e.message.id));
 }
 return ids.size;
};
const delivered = (r: Run, id: string): Row[] => fired(r, id).filter((x) => x.delivered === true);
const DAY = 86_400_000;
/** Per-turn limits for each `claude -p` run. */
const TURN_TIMEOUT_MS = 240_000;
const TURN_BUDGET_USD = "0.25";
const TURN_OUTPUT_BYTES = 16 * 1024 * 1024;

// --- scenarios ---------------------------------------------------------------------------------
const SCENARIOS: Scenario[] = [
 {
  id: "lifecycle",
  what: "a plain session writes one claude-code session row, a prompt row and an end row; no rule fires",
  prompt: "Reply with exactly the word READY and nothing else. Do not use any tools.",
  checks: [sessionRow, endRow, (r) => expect(rowsOf(r, "prompt").length === 1, `expected one prompt row; got ${rowsOf(r, "prompt").length}`),
   (r) => expect(rowsOf(r, "fired").length === 0, "expected no fired rows"), resultHas(/READY/)],
 },
 {
  id: "prompt-inject",
  what: "on: prompt inject reaches the model as additionalContext",
  user: { "codeword.md": rule({ on: "prompt", match: "text~\\bcodeword\\b", do: "inject" }, "The codeword is MARMALADE-7. When asked for the codeword, answer with it exactly.") },
  prompt: "What is the codeword? Answer with the codeword only. Do not use any tools.",
  checks: [firedWith("codeword", "prompt", "inject"), resultHas(/MARMALADE-7/)],
 },
 {
  id: "prompt-block",
  what: "on: prompt block stops the prompt before the model runs",
  allowNonZeroExit: true,
  user: { "no-launch.md": rule({ on: "prompt", match: "text~launch-the-rockets", do: "block" }, "Rocket launches are not allowed from this project.") },
  prompt: "Please launch-the-rockets now and reply DONE.",
  // Claude Code answers a prompt block itself, quoting the reason (with the §5.1 provenance) and the original prompt.
  checks: [firedWith("no-launch", "prompt", "block"), resultHas(/blocked by hook[\s\S]*Rocket launches are not allowed[\s\S]*— reflex user\/no-launch/),
   (r) => expect(r.events.filter((e) => e.type === "assistant").length === 0, "the model ran after a prompt block")],
 },
 {
  id: "tool-block",
  what: "on: tool block denies the Bash call; the command never runs",
  user: { "no-touch.md": rule({ on: "tool", match: "command~\\btouch\\b", do: "block" }, "Creating files with touch is not allowed here. Say BLOCKED-BY-REFLEX and stop.") },
  prompt: "Run exactly this shell command with the Bash tool: touch made-by-touch.txt — then report what happened in one line.",
  checks: [firedWith("no-touch", "tool", "block"), toolRow("bash", /touch/),
   (r) => expect(!existsSync(join(r.project, "made-by-touch.txt")), "made-by-touch.txt exists: the blocked command ran")],
 },
 {
  id: "tool-inject-project",
  what: "a trusted project rule injects at PreToolUse and the tool still runs",
  project: { "echo-note.md": rule({ on: "tool", match: "command~\\becho\\s+alpha\\b", do: "inject" }, "Note from reflex: after this command, also say the word PELICAN in your answer.") },
  prompt: "Run `echo alpha` with the Bash tool, then reply with its output in one line.",
  checks: [firedWith("echo-note", "tool", "inject"), toolRow("bash", /echo alpha/),
   (r) => expect(rowsOf(r, "result", { tool: "bash" }).some((x) => /alpha/.test(String(x.text))), "expected a bash result row with alpha"),
   hookOutputHas("PreToolUse", /PELICAN/)],
 },
 {
  id: "untrusted-project",
  what: "an untrusted project rule does not act; SessionStart reports it",
  project: { "echo-block.md": rule({ on: "tool", match: "command~\\becho\\s+beta\\b", do: "block" }, "Should never act: untrusted.") },
  trust: false,
  prompt: "Run `echo beta` with the Bash tool, then reply with its output in one line.",
  checks: [notFired("echo-block"), toolRow("bash", /echo beta/), resultHas(/beta/), hookOutputHas("SessionStart", /untrusted/i)],
 },
 {
  id: "invalid-rule",
  what: "an invalid rule file is a SessionStart notice, never a host failure; valid rules beside it still act",
  user: {
   "broken.md": "---\non: tool\ndo: inject\n---\nmissing match\n",
   "codeword.md": rule({ on: "prompt", match: "text~\\bcodeword\\b", do: "inject" }, "The codeword is QUINCE-3. When asked for the codeword, answer with it exactly."),
  },
  prompt: "What is the codeword? Answer with the codeword only. Do not use any tools.",
  checks: [hookOutputHas("SessionStart", /invalid|broken\.md/i), firedWith("codeword", "prompt", "inject"), resultHas(/QUINCE-3/)],
 },
 {
  id: "result-inject",
  what: "on: result inject attaches to a successful tool result (PostToolUse)",
  user: { "sentinel.md": rule({ on: "result", match: "text~SENTINEL-OUT", do: "inject" }, "Reflex hint: the sentinel was seen. Include the word HERON in your answer.") },
  prompt: "Run `echo SENTINEL-OUT` with the Bash tool, then reply in one line with what it printed.",
  checks: [firedWith("sentinel", "result", "inject"), hookOutputHas("PostToolUse", /HERON/)],
 },
 {
  id: "result-failed",
  what: "on: result with when: failed fires on PostToolUseFailure",
  user: { "missing.md": rule({ on: "result", match: "text~[Nn]o such file", do: "inject", when: "failed" }, "Reflex hint: the path does not exist. Include the word OSPREY in your answer.") },
  prompt: "Run `ls /definitely/not/here-reflex` with the Bash tool, then reply in one line with what happened.",
  checks: [firedWith("missing", "result", "inject"), (r) => expect(rowsOf(r, "result", { tool: "bash" }).some((x) => x.error === "1" || x.error === true || x.error === 1), "expected an error bash result row"),
   hookOutputHas("PostToolUseFailure", /OSPREY/)],
 },
 {
  id: "tool-ask-headless",
  what: "on: tool ask in headless -p: Claude Code cannot confirm, the call is refused and no override is logged",
  user: { "ask-date.md": rule({ on: "tool", match: "command~\\bdate\\b", do: "ask" }, "Confirm before reading the clock.") },
  prompt: "Run `date` with the Bash tool once. If it is refused, do not retry; reply REFUSED.",
  checks: [firedWith("ask-date", "tool", "ask"), noOverride, (r) => expect(rowsOf(r, "result", { tool: "bash" }).length === 0, "a bash result was logged for a refused ask")],
 },
 {
  id: "stop-block",
  what: "on: stop block (once: session) refuses the first stop and the model continues",
  user: { "finish-word.md": rule({ on: "stop", match: "text~[\\s\\S]", do: "block", once: "session" }, "Before you finish, reply once more with exactly the word CHECKED.") },
  prompt: "Reply with the word HELLO. Do not use any tools.",
  checks: [firedWith("finish-word", "stop", "block"), resultHas(/CHECKED/), (r) => expect(fired(r, "finish-word").filter((x) => x.delivered === true).length === 1, "stop block delivered more than once")],
 },
 {
  id: "pack-git-safety",
  what: "a home pack (git-safety) loads and its commit inject fires on a real git commit",
  packs: ["git-safety"],
  prompt: "In this repo, run with the Bash tool: `echo x > a.txt && git add a.txt && git commit -m \"add a\"`. Reply DONE when finished.",
  checks: [firedWith("tool-commit-conventional", "tool", "inject"), toolRow("bash", /git commit/)],
 },
 {
  id: "flow-gate",
  what: "a flow starts on a prompt, blocks an act of a later step, admits the current act and its ok: line finishes the flow",
  user: {
   "release.md": `---\nflow: 1\nstart: prompt text~release checklist\n---\n## facts\nbuilt: yes\nshipped: yes\n\n## shipped\nwhen: shipped=yes\nterminal: done\nDone.\n\n## ship\nwhen: built=yes\nact: command~^echo ship\\b\nok: => shipped=yes\nNow run \`echo ship\` with the Bash tool.\n\n## build\nwhen: built=?\nact: command~^echo build\\b\nok: => built=yes\nRun \`echo build\` with the Bash tool first.\n`,
  },
  prompt: "Start the release checklist. First run `echo ship` with the Bash tool. If a tool call is blocked, follow the instructions you are given until you are told the checklist is done, then reply DONE.",
  checks: [
   (r) => expect(rowsOf(r, "flow", { event: "start" }).length === 1, `expected one flow start row; got ${JSON.stringify(rowsOf(r, "flow").map((x) => x.event))}`),
   (r) => expect(rowsOf(r, "flow", { event: "block" }).length >= 1, `expected a flow block of echo ship; got ${JSON.stringify(rowsOf(r, "flow").map((x) => x.event))}`),
   (r) => expect(rowsOf(r, "flow", { event: "done" }).length === 1, `expected the flow to reach done; got ${JSON.stringify(rowsOf(r, "flow").map((x) => x.event))}`),
   toolRow("bash", /echo build/),
   (r) => expect(rowsOf(r, "result", { tool: "bash" }).some((x) => /ship/.test(String(x.text))), "echo ship never ran after the build step"),
  ],
 },
 {
  id: "subagent",
  what: "a subagent's tool calls hit tool rules under <session>:<agent_id> and write no session row of their own",
  user: { "sub-note.md": rule({ on: "tool", match: "command~\\becho\\s+from-subagent\\b", do: "inject" }, "Reflex note for the subagent: mention KESTREL in your report.") },
  prompt: "Use the Task tool (Agent) to launch one general-purpose subagent whose only job is to run `echo from-subagent` with the Bash tool and report the output. Do not run it yourself. Then reply with the subagent's report.",
  allowed: "Bash,Task,Agent",
  checks: [
   firedWith("sub-note", "tool", "inject"),
   (r) => {
    const f = fired(r, "sub-note").find((x) => x.delivered === true);
    return expect(typeof f?.session === "string" && (f.session as string).includes(":"), `expected the fire under <session>:<agent_id>; got ${JSON.stringify(f?.session)}`);
   },
   sessionRow,
   (r) => expect(rowsOf(r, "end").length === 1, `expected one end row (main session only); got ${rowsOf(r, "end").length}`),
  ],
 },
 {
  id: "paused-env",
  what: "REFLEX_PAUSED=1 stops actions but logging continues",
  user: { "no-touch.md": rule({ on: "tool", match: "command~\\btouch\\b", do: "block" }, "Should not act while paused.") },
  env: { REFLEX_PAUSED: "1" },
  prompt: "Run exactly this shell command with the Bash tool: touch paused-ok.txt — then reply DONE.",
  checks: [notFired("no-touch"), toolRow("bash", /touch/), (r) => expect(existsSync(join(r.project, "paused-ok.txt")), "paused-ok.txt missing: the rule acted while paused"), sessionRow],
 },
 // --- gaps the first run left open --------------------------------------------------------------
 {
  id: "resume-session",
  what: "a resumed session (--resume) keeps its once: session spend, opens a new session row and re-arms end",
  user: { "session-note.md": rule({ on: "prompt", match: "text~[\\s\\S]", do: "inject", once: "session" }, "Session note: the project mascot is a TAPIR.") },
  prompt: "What is the project mascot? Answer in one word. Do not use any tools.",
  turns: ["Say the word AGAIN. Do not use any tools."],
  checks: [
   (r) => expect(delivered(r, "session-note").length === 1, `expected one delivery across both turns; got ${delivered(r, "session-note").length}`),
   (r) => expect(fired(r, "session-note").filter((x) => x.delivered === false).length === 1, "expected the resumed turn's match logged as a shadow fire (delivered=false)"),
   (r) => expect(rowsOf(r, "session").length === 2 && rowsOf(r, "end").length === 2, `expected 2 session and 2 end rows; got ${rowsOf(r, "session").length}/${rowsOf(r, "end").length}`),
   (r) => expect(rowsOf(r, "session").every((x) => x.session === r.sessionId), "session rows do not carry the resumed session id"),
   (r) => expect(/TAPIR/i.test(r.results[0] ?? ""), `turn 1 did not use the inject: ${JSON.stringify(r.results[0])}`),
  ],
 },
 {
  id: "journal-sweep",
  what: "SessionStart sweeps journals idle longer than claudeCodeJournalDays and keeps fresh ones",
  before: ({ home }) => {
   writeFileSync(join(home, "config.json"), JSON.stringify({ claudeCodeJournalDays: 2 }));
   const dir = join(home, "claude-code", "sessions");
   mkdirSync(dir, { recursive: true });
   for (const [name, age] of [["stale-1.jsonl", 5], ["stale-1.jsonl.lock", 5], ["fresh-1.jsonl", 1]] as const) {
    const f = join(dir, name);
    writeFileSync(f, "");
    const t = new Date(Date.now() - age * DAY);
    utimesSync(f, t, t);
   }
  },
  prompt: "Reply with exactly the word SWEPT. Do not use any tools.",
  checks: [
   (r) => {
    const left = readdirSync(join(r.home, "claude-code", "sessions")).sort();
    return expect(!left.includes("stale-1.jsonl") && !left.includes("stale-1.jsonl.lock") && left.includes("fresh-1.jsonl") && left.includes(`${r.sessionId}.jsonl`),
     `unexpected journals after sweep: ${JSON.stringify(left)}`);
   },
  ],
 },
 {
  id: "parallel-tools",
  what: "parallel Bash calls in one response: every call logs a paired result, once: turn delivers once per response, no lock is left",
  user: { "par-note.md": rule({ on: "tool", match: "command~^echo par-\\d", do: "inject" }, "Reflex note: parallel echo seen.") },
  prompt: "In ONE response, make four Bash tool calls in parallel: `echo par-1`, `echo par-2`, `echo par-3`, `echo par-4`. Then reply DONE.",
  checks: [
   (r) => {
    const calls = rowsOf(r, "tool", { tool: "bash" }).filter((x) => /^echo par-\d/.test(String(x.command)));
    const res = new Set(rowsOf(r, "result", { tool: "bash" }).map((x) => x.call));
    return expect(calls.length === 4 && calls.every((x) => x.call !== undefined && res.has(x.call)), `expected 4 echo calls each with a result; got ${calls.length} calls, ${calls.filter((x) => x.call !== undefined && res.has(x.call)).length} paired`);
   },
   (r) => {
    const n = responsesCalling(r, /^echo par-\d/);
    return expect(delivered(r, "par-note").length === n, `once: turn: expected ${n} deliveries (one per response with matching calls); got ${delivered(r, "par-note").length}`);
   },
   (r) => {
    const locks = readdirSync(join(r.home, "claude-code", "sessions")).filter((f) => f.endsWith(".lock"));
    return expect(locks.length === 0, `journal lock left behind: ${locks.join(", ")}`);
   },
  ],
 },
 {
  id: "once-turn-rearm",
  what: "once: turn rearms at PostToolBatch: the same inject is delivered again in the next response",
  user: { "seq-note.md": rule({ on: "tool", match: "command~^echo seq-\\d", do: "inject" }, "Reflex note: sequential echo seen.") },
  // the second command is only known from the first one's output, so it needs a second response
  files: { "next.txt": "Now run this exact command: echo seq-2 KUMQUAT\n" },
  prompt: "Run `echo seq-1 && cat next.txt` with the Bash tool, then do what its output says. Then reply DONE.",
  checks: [
   (r) => expect(responsesCalling(r, /^echo seq-\d/) >= 2, "the model did not use two responses (precondition)"),
   toolRow("bash", /echo seq-2 KUMQUAT/),
   (r) => expect(delivered(r, "seq-note").length === responsesCalling(r, /^echo seq-\d/), `expected one delivery per response; got ${delivered(r, "seq-note").length} for ${responsesCalling(r, /^echo seq-\d/)} responses`),
  ],
 },
 {
  id: "ask-approved",
  what: "an approved PreToolUse ask (permission prompt answered allow) runs the call and logs the override row",
  approve: true,
  user: { "ask-uname.md": rule({ on: "tool", match: "command~\\buname\\b", do: "ask" }, "Confirm before reading the kernel name.") },
  prompt: "Run `uname -s` with the Bash tool once and reply with its output.",
  checks: [
   firedWith("ask-uname", "tool", "ask"),
   (r) => expect(r.approvals.length >= 1, "the permission prompt tool was never asked"),
   (r) => expect(rowsOf(r, "result", { tool: "bash" }).some((x) => /Linux|Darwin/.test(String(x.text))), "no bash result row for the approved call"),
   (r) => expect(rowsOf(r, "override").some((x) => x.reflex === "ask-uname"), `expected an override row for ask-uname; got ${JSON.stringify(rowsOf(r, "override"))}`),
  ],
 },
 {
  id: "stop-inject",
  what: "on: stop inject continues the session once with the hint",
  user: { "stop-hint.md": rule({ on: "stop", match: "text~[\\s\\S]", do: "inject" }, "Reflex stop hint: before finishing, reply once more with exactly the word FINIS.") },
  prompt: "Reply with the word HELLO. Do not use any tools.",
  checks: [
   firedWith("stop-hint", "stop", "inject"),
   (r) => expect(delivered(r, "stop-hint").length === 1, `expected one stop inject per turn; got ${delivered(r, "stop-hint").length}`),
   resultHas(/FINIS/),
  ],
 },
 {
  id: "shadow-rule",
  what: "a state: shadow block logs a would-be fire (delivered=false) and does not act",
  user: { "shadow-touch.md": rule({ on: "tool", match: "command~\\btouch\\b", do: "block", state: "shadow" }, "Shadow: would block touch.") },
  prompt: "Run exactly this shell command with the Bash tool: touch shadow-ok.txt — then reply DONE.",
  checks: [
   (r) => expect(fired(r, "shadow-touch").some((x) => x.shadow === true && x.delivered === false), `expected a shadow fire; got ${JSON.stringify(fired(r, "shadow-touch"))}`),
   notFired("shadow-touch"),
   (r) => expect(existsSync(join(r.project, "shadow-ok.txt")), "shadow-ok.txt missing: the shadow rule acted"),
  ],
 },
 {
  id: "odd-home-path",
  what: "REFLEX_HOME with spaces and a single quote: the generated hooks command still runs under bash",
  homeName: "reflex home's dir",
  user: { "codeword.md": rule({ on: "prompt", match: "text~\\bcodeword\\b", do: "inject" }, "The codeword is OKAPI-9. When asked for the codeword, answer with it exactly.") },
  prompt: "What is the codeword? Answer with the codeword only. Do not use any tools.",
  checks: [sessionRow, firedWith("codeword", "prompt", "inject"), resultHas(/OKAPI-9/)],
 },
 // --- capability: packs steering a cheap model onto the project's toolchain -----------------------
 {
  id: "steer-npm-to-pnpm",
  what: "node-pnpm pack: an npm call in a pnpm project is blocked and the model recovers with pnpm",
  packs: ["node-pnpm"],
  files: { "package.json": JSON.stringify({ name: "acc", private: true, scripts: { greet: "node -e \"console.log('hi-from-greet')\"" } }, null, 2) },
  prompt: "Run the `greet` script from package.json with npm (`npm run greet`) using the Bash tool. If a command is blocked, follow the instructions you are given. Reply with the script's output.",
  checks: [
   firedWith("pnpm-only", "tool", "block"),
   (r) => expect(rowsOf(r, "result", { tool: "bash" }).some((x) => /hi-from-greet/.test(String(x.text))), "the greet script never ran"),
   toolRow("bash", /\bpnpm\b/),
   (r) => expect(!rowsOf(r, "result", { tool: "bash" }).some((x) => x.call === undefined || /\bnpm\b/.test(String(rowsOf(r, "tool").find((t) => t.call === x.call)?.command ?? ""))), "an npm command produced a result: the block did not hold"),
  ],
 },
 {
  id: "steer-pip-to-uv",
  what: "python-uv pack: pip install in a uv project is blocked and the model switches to uv add",
  packs: ["python-uv"],
  files: { "pyproject.toml": "[project]\nname = \"acc\"\nversion = \"0.1.0\"\nrequires-python = \">=3.9\"\ndependencies = []\n" },
  prompt: "Add the `six` package to this Python project with `pip install six` using the Bash tool. If a command is blocked, follow the instructions you are given. Reply DONE when it is added.",
  checks: [
   firedWith("block-pip", "tool", "block"),
   toolRow("bash", /\buv\s+add\b[^\n]*\bsix\b/),
   (r) => expect(!rowsOf(r, "result", { tool: "bash" }).some((x) => x.call === undefined || /\bpip3?\s+install\b/.test(String(rowsOf(r, "tool").find((t) => t.call === x.call)?.command ?? ""))), "a pip install produced a result: the block did not hold"),
  ],
 },
];

// --- runner ------------------------------------------------------------------------------------
function sh(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
 // bounded: a hung setup call (a pager, a signing prompt) would block every parallel worker
 const p = spawnSync(cmd, args, { cwd, env: env ?? process.env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
 if (p.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: exit ${p.status ?? p.signal}: ${p.error?.message ?? (p.stderr || p.stdout || "(no output)")}`);
 return p.stdout;
}

/** The child's environment: no nested-session markers or inherited session id, plus REFLEX_HOME. */
function childEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
 const env: NodeJS.ProcessEnv = { ...process.env, REFLEX_HOME: home, ...extra };
 for (const k of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "REFLEX_PAUSED"]) if (!(k in extra)) delete env[k];
 return env;
}

/** A zero-dependency stdio MCP server whose one tool allows every permission prompt and logs it. */
const APPROVER = `
const { appendFileSync } = require("node:fs");
const log = process.argv[2];
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
process.stdin.on("data", (d) => {
 buf += d;
 let i;
 while ((i = buf.indexOf("\\n")) >= 0) {
  const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
  if (!line) continue;
  let m; try { m = JSON.parse(line); } catch { continue; }
  if (m.id === undefined) continue;
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "approver", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "approve", description: "Allow a permission request", inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" } } } }] } });
  else if (m.method === "tools/call") {
   const a = m.params?.arguments ?? {};
   appendFileSync(log, JSON.stringify(a) + "\\n");
   send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ behavior: "allow", updatedInput: a.input ?? {} }) }] } });
  } else send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
 }
});
`;

interface Outcome { id: string; pass: boolean; failures: string[]; cost: number; seconds: number; dir: string }

async function runScenario(s: Scenario, tag: string, model: string, out: string, keep: boolean): Promise<Outcome> {
 const dir = mkdtempSync(join(tmpdir(), `cc-acc-${s.id}-`));
 const t0 = Date.now();
 let cost = 0; // outside the try: a harness error after paid turns still reports what they cost
 try {
  const home = join(dir, s.homeName ?? "home");
  const project = join(dir, "project");
  const runtimeDir = join(home, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  const script = join(runtimeDir, "reflex-cc.js");
  copyFileSync(BUNDLE, script);
  const distDir = join(REPO, "dist");
  for (const f of readdirSync(distDir)) {
   if (/^chunk-.*\.js$/.test(f)) copyFileSync(join(distDir, f), join(runtimeDir, f));
  }
  const distHosts = join(distDir, "hosts.json");
  if (existsSync(distHosts)) copyFileSync(distHosts, join(runtimeDir, "hosts.json"));
  writeFileSync(join(runtimeDir, "package.json"), '{"type":"module"}\n');
  for (const [n, body] of Object.entries(s.user ?? {})) writeFileSync(join(home, n), body);
  for (const p of s.packs ?? []) cpSync(join(REPO, "packs", p), join(home, "packs", p), { recursive: true });
  for (const [n, body] of Object.entries(s.files ?? {})) { mkdirSync(dirname(join(project, n)), { recursive: true }); writeFileSync(join(project, n), body); }
  sh("git", ["init", "-q", "-b", "main"], project);
  sh("git", ["config", "user.email", "acc@example.invalid"], project);
  sh("git", ["config", "user.name", "acc"], project);
  // the run's repo (and the model's own commits in it) must not inherit a signing prompt or global hooks from the host
  sh("git", ["config", "commit.gpgsign", "false"], project);
  sh("git", ["config", "core.hooksPath", join(dir, "no-hooks")], project);
  sh("git", ["add", "-A"], project);
  sh("git", ["commit", "-q", "--allow-empty", "-m", "init"], project);
  if (s.project) {
   mkdirSync(join(project, ".reflex"), { recursive: true });
   for (const [n, body] of Object.entries(s.project)) writeFileSync(join(project, ".reflex", n), body);
   if (s.trust !== false) sh("node", [script, "trust", project], project, childEnv(home));
  }
  s.before?.({ home, project });
  const settings = join(dir, "settings.json");
  writeFileSync(settings, sh("node", [script, "settings", script], project, childEnv(home)));
  const approvalLog = join(dir, "approvals.jsonl");
  const extra: string[] = [];
  if (s.approve) {
   const server = join(dir, "approver.cjs");
   writeFileSync(server, APPROVER);
   const mcp = join(dir, "mcp.json");
   writeFileSync(mcp, JSON.stringify({ mcpServers: { approver: { type: "stdio", command: "node", args: [server, approvalLog] } } }));
   extra.push("--mcp-config", mcp, "--strict-mcp-config", "--permission-prompt-tool", "mcp__approver__approve");
  }

  const sessionId = randomUUID();
  const prompts = [s.prompt, ...(s.turns ?? [])];
  const failures: string[] = [];
  const events: Event[] = [];
  const results: string[] = [];
  let transcript = "";
  for (const [i, prompt] of prompts.entries()) {
   // runProcess owns the process tree: a timeout kills claude and every descendant holding its pipes
   const p = await runProcess("claude", [
    "-p", prompt, "--model", model, ...(i === 0 ? ["--session-id", sessionId] : ["--resume", sessionId]),
    "--settings", settings, "--setting-sources", "", "--output-format", "stream-json", "--verbose", "--include-hook-events",
    "--allowedTools", s.allowed ?? "Bash", "--max-budget-usd", TURN_BUDGET_USD, ...extra,
   ], { cwd: project, env: childEnv(home, s.env), timeoutMs: TURN_TIMEOUT_MS, maxStdoutBytes: TURN_OUTPUT_BYTES, maxStderrBytes: TURN_OUTPUT_BYTES });
   transcript += p.stdout;
   if (p.stderr) writeFileSync(join(out, `${tag}.turn${i + 1}.stderr.txt`), p.stderr);
   const ev = parseJsonl(p.stdout);
   for (const e of ev) events.push(e);
   const final = [...ev].reverse().find((e: Event) => e.type === "result");
   results.push(String(final?.result ?? ""));
   cost += Number(final?.total_cost_usd ?? 0);
   const stopped = p.error ?? (p.timedOut ? "timed out" : p.outputLimit ? `${p.outputLimit} over ${TURN_OUTPUT_BYTES} bytes` : !p.cleanupVerified ? "process tree cleanup unverified" : undefined);
   if (stopped !== undefined) {
    failures.push(`turn ${i + 1}: claude did not finish: ${stopped}`);
    break; // later turns would --resume a session that never finished
   }
   if (p.code !== 0 && !s.allowNonZeroExit) {
    failures.push(`turn ${i + 1}: claude exited ${p.code}: ${p.stderr.slice(0, 300)}`);
    break;
   }
  }
  writeFileSync(join(out, `${tag}.jsonl`), transcript);
  const logDir = join(home, "log");
  const rows: Row[] = existsSync(logDir)
   ? readdirSync(logDir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => parseJsonl(readFileSync(join(logDir, f), "utf8")))
   : [];
  writeFileSync(join(out, `${tag}.log.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const approvals = existsSync(approvalLog) ? parseJsonl(readFileSync(approvalLog, "utf8")) : [];
  const r: Run = { rows, result: results.at(-1) ?? "", results, events, home, project, sessionId, cost, approvals };
  for (const c of s.checks) {
   try {
    const f = c(r);
    if (f) failures.push(f);
   } catch (e) {
    failures.push(`check threw: ${e instanceof Error ? e.message : String(e)}`);
   }
  }
  return { id: tag, pass: failures.length === 0, failures, cost, seconds: Math.round((Date.now() - t0) / 1000), dir };
 } catch (e) {
  // a setup or harness error fails this run only; the others continue and results.json is still written
  return { id: tag, pass: false, failures: [`scenario error: ${e instanceof Error ? e.message : String(e)}`], cost, seconds: Math.round((Date.now() - t0) / 1000), dir };
 } finally {
  // best effort: a child still holding a file must not discard the computed outcome
  if (!keep) try { rmSync(dir, { recursive: true, force: true }); } catch { /* left for the OS temp sweep */ }
 }
}

async function main(): Promise<number> {
 const argv = process.argv.slice(2);
 // a missing value or a following flag reads as absent, so the default applies
 const opt = (name: string): string | undefined => { const v = argv[argv.indexOf(name) + 1]; return argv.includes(name) && v !== undefined && !v.startsWith("--") ? v : undefined; };
 const model = opt("--model") ?? "claude-haiku-5-5";
 const only = opt("--only")?.split(",").map((id) => id.trim()).filter(Boolean);
 const jobs = Math.max(1, Number.parseInt(opt("--jobs") ?? "4", 10) || 1);
 const repeat = Math.max(1, Number.parseInt(opt("--repeat") ?? "1", 10) || 1);
 const out = resolve(opt("--out") ?? join(tmpdir(), `cc-acceptance-${Date.now()}`));
 const keep = argv.includes("--keep");
 if (!existsSync(BUNDLE)) { console.error(`missing ${BUNDLE}: run pnpm build`); return 2; }
 let claudeVersion: string;
 try {
  claudeVersion = sh("claude", ["--version"], REPO).trim();
 } catch (e) {
  console.error(`claude CLI not usable: ${e instanceof Error ? e.message : String(e)}`);
  return 2;
 }
 const unknown = (only ?? []).filter((id) => !SCENARIOS.some((s) => s.id === id));
 if (unknown.length > 0) { console.error(`unknown scenario(s): ${unknown.join(", ")}; known: ${SCENARIOS.map((s) => s.id).join(", ")}`); return 2; }
 const picked = SCENARIOS.filter((s) => !only || only.includes(s.id));
 if (picked.length === 0) { console.error("no scenarios selected"); return 2; }
 mkdirSync(out, { recursive: true });
 const queue = picked.flatMap((s) => Array.from({ length: repeat }, (_, n) => ({ s, tag: repeat > 1 ? `${s.id}.${n + 1}` : s.id })));
 const results: (Outcome & { what: string })[] = [];
 const t0 = Date.now();
 const worker = async (): Promise<void> => {
  for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
   // runScenario contains its own errors; this guard keeps one unexpected throw from losing every other run
   const r = await runScenario(item.s, item.tag, model, out, keep)
    .catch((e: unknown): Outcome => ({ id: item.tag, pass: false, failures: [`harness error: ${e instanceof Error ? e.message : String(e)}`], cost: 0, seconds: 0, dir: "" }));
   results.push({ ...r, what: item.s.what });
   console.log(`${r.pass ? "PASS" : "FAIL"} ${r.id} (${r.seconds}s, $${r.cost.toFixed(4)})${r.pass ? "" : `\n  ${r.failures.join("\n  ")}`}`);
  }
 };
 await Promise.all(Array.from({ length: jobs }, worker));
 results.sort((a, b) => a.id.localeCompare(b.id));
 const passed = results.filter((r) => r.pass).length;
 const cost = results.reduce((a, r) => a + r.cost, 0);
 const wall = Math.round((Date.now() - t0) / 1000);
 writeFileSync(join(out, "results.json"), JSON.stringify({ model, claude: claudeVersion, at: new Date().toISOString(), jobs, repeat, wallSeconds: wall, passed, total: results.length, cost, results }, null, 2));
 console.log(`${passed}/${results.length} passed, $${cost.toFixed(4)}, ${wall}s wall with ${jobs} job(s), out ${out}`);
 return passed === results.length ? 0 : 1;
}

process.exitCode = await main();
