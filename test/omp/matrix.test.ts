// Matrix test: every event × do × scope × state × once cell (4·3·3·2·2 = 144) goes through
// the REAL parser (loadReflexes + the real trust API for project files) and, when accepted,
// one deterministic scenario through the real adapter + fake host. The scenario fires the
// matching event twice in the same host turn and asserts against `expected(cell, occurrence)`.
//
// Reference semantics (SPEC §1/§5): shadow never acts; once:session acts once per session
// (spent on delivery); once:turn injects act once per turn while guards act on every match;
// precedence block > ask > inject means exactly one action shape ever comes back.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReflexes, projectKey } from "../../src/core/index.ts";
import { isTrusted, loadTrust } from "../../src/loop/index.ts";
import reflex from "../../src/omp/index.ts";
import type { LogRow, ReflexAction, ReflexEvent, ReflexScope, ReflexState } from "../../src/types.ts";
import { makePi } from "./fake-host.ts";

const EVENTS: readonly ReflexEvent[] = ["prompt", "tool", "result", "stop"];
const ACTIONS: readonly ReflexAction[] = ["inject", "block", "ask"];
const SCOPES: readonly ReflexScope[] = ["project", "user", "pack"];
const STATES: readonly ReflexState[] = ["active", "shadow"];
const ONCES = ["turn", "session"] as const;

type Cell = { event: ReflexEvent; do: ReflexAction; scope: ReflexScope; state: ReflexState; once: "turn" | "session" };
type Expect = { returnsBlock: boolean; returnsAsk: boolean; injects: boolean; delivered: boolean };

const NONE: Expect = { returnsBlock: false, returnsAsk: false, injects: false, delivered: false };

/** Cells the parser must reject at load: result+block/ask, stop+block without once:session. */
function rejected(cell: Cell): boolean {
 return (
  (cell.event === "result" && (cell.do === "block" || cell.do === "ask")) ||
  (cell.event === "stop" && cell.do === "block" && cell.once !== "session")
 );
}

/**
 * Reference function for one deterministic scenario occurrence. Occurrences 1 and 2 fire in
 * the SAME host turn, so a spent once:turn inject (suppressed on repeat) and a spent
 * once:session allowance both show up here, while once:turn guards act on both.
 */
function expected(cell: Cell, occurrence: 1 | 2): Expect {
 if (cell.state === "shadow") return NONE; // shadow fires but never acts
 if (cell.once === "session" && occurrence === 2) return NONE; // allowance spent on delivery 1
 if (cell.do === "inject" && occurrence === 2) return NONE; // once:turn inject spent within this turn
 if (cell.do === "block") return { returnsBlock: true, returnsAsk: false, injects: false, delivered: true };
 if (cell.do === "ask") return { returnsBlock: false, returnsAsk: true, injects: false, delivered: true };
 return { returnsBlock: false, returnsAsk: false, injects: true, delivered: true };
}

const MARK = "quuxcell";

/** D8 provenance: host-visible block/ask reasons end with `\n— reflex <scope>/<id>`. */
const reason = (cell: Cell, body: string): string => `${body}\n— reflex ${cell.scope}/cell`;

let home = "";
let repo = "";
let oldEnv: string | undefined;

beforeEach(() => {
 home = mkdtempSync(join(tmpdir(), "reflex-mtx-home-"));
 repo = mkdtempSync(join(tmpdir(), "reflex-mtx-repo-"));
 mkdirSync(join(repo, ".reflex"), { recursive: true });
 oldEnv = process.env.REFLEX_HOME;
 process.env.REFLEX_HOME = home;
});

afterEach(() => {
 if (oldEnv === undefined) delete process.env.REFLEX_HOME;
 else process.env.REFLEX_HOME = oldEnv;
 rmSync(home, { recursive: true, force: true });
 rmSync(repo, { recursive: true, force: true });
});

type FiredRow = Extract<LogRow, { kind: "fired" }>;

function rows(): LogRow[] {
 const file = join(home, "log", `${projectKey(repo)}.jsonl`);
 return readFileSync(file, "utf-8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as LogRow);
}

const firedFor = (id: string): FiredRow[] =>
 rows().filter((r): r is FiredRow => r.kind === "fired" && r.reflex === id);

const overrides = (): number => rows().filter((r) => r.kind === "override").length;

async function runCell(cell: Cell): Promise<void> {
 const body = `BODY ${cell.event}/${cell.do}/${cell.scope}/${cell.state}/${cell.once}`;
 const front = [
  `on: ${cell.event}`,
  cell.event === "tool" ? `match: command~^${MARK}` : `match: ${MARK}`,
  `do: ${cell.do}`,
  `state: ${cell.state}`,
  `once: ${cell.once}`,
 ].join("\n");

 const path =
  cell.scope === "project"
   ? join(repo, ".reflex", "cell.md")
   : cell.scope === "pack"
    ? (mkdirSync(join(home, "packs", "p"), { recursive: true }), join(home, "packs", "p", "cell.md"))
    : join(home, "cell.md");
 writeFileSync(path, `---\n${front}\n---\n${body}\n`);

 // real adapter binding; project files trusted through the real /reflex trust API
 const fake = makePi(repo, { confirm: () => true });
 reflex(fake.pi);
 await fake.emit("session_start", {});
 if (cell.scope === "project") await fake.command()!.handler("trust", fake.ctx);

 // the real parser
 const loaded = loadReflexes({
  root: repo,
  home,
  project: { key: projectKey(repo), root: repo },
  isTrusted: (h) => isTrusted(loadTrust(home), h),
 });

 if (rejected(cell)) {
  expect(loaded.errors.some((e) => e.path === path && e.message.length > 0)).toBe(true);
  expect(loaded.reflexes.some((r) => r.path === path)).toBe(false);
  return;
 }

 const rx = loaded.reflexes.find((r) => r.path === path);
 expect(rx).toMatchObject({ on: cell.event, do: cell.do, state: cell.state, once: cell.once, scope: cell.scope });

 const exp1 = expected(cell, 1);
 const exp2 = expected(cell, 2);

 // --- occurrence 1, then occurrence 2, both inside the same host turn ---------------------
 for (const [occ, exp] of [[1, exp1], [2, exp2]] as const) {
  const overridesBefore = overrides();
  const messagesBefore = fake.messages.length;
  const text = `please ${MARK} now`;

  if (cell.event === "prompt") {
   const res = await fake.emit("input", { text, source: "interactive" });
   if (exp.returnsBlock) {
    expect(res).toEqual({ handled: true }); // stopped at ingress; dispatch never fires
    expect(fake.notifies.some((n) => n.includes(body))).toBe(true);
   } else {
    expect(res).toBeUndefined();
    const dispatch = await fake.emit("before_agent_start", { prompt: text, systemPrompt: "" });
    if (exp.injects) {
     // delivery is the handler's return value: a message appended after the original batch
     expect(dispatch).toEqual({ message: { customType: "reflex", content: body, display: false } });
    } else {
     expect(dispatch).toBeUndefined();
    }
    expect(fake.messages).toHaveLength(messagesBefore); // never queued via sendMessage
   }
  } else if (cell.event === "tool") {
   const res = await fake.emit("tool_call", { toolName: "bash", input: { command: `${MARK} run` } });
   if (exp.returnsBlock) expect(res).toEqual({ block: true, reason: reason(cell, body) });
   else if (exp.injects) expect(res).toEqual({ additionalContext: body });
   else expect(res).toBeUndefined();
  } else if (cell.event === "result") {
   const res = await fake.emit("tool_result", {
    toolName: "bash",
    input: {},
    isError: true,
    content: [{ type: "text", text: `${MARK} boom` }],
   });
   if (exp.injects) expect(res).toEqual({ additionalContext: body });
   else expect(res).toBeUndefined();
  } else {
   const res = await fake.emit("session_stop", { text: `done ${MARK}` });
   if (exp.returnsBlock) expect(res).toEqual({ decision: "block", reason: reason(cell, body) });
   else if (exp.injects) expect(res).toEqual({ continue: true, additionalContext: body });
   else expect(res).toBeUndefined();
  }

  // an approved ask is the only override source; precedence: exactly one action shape
  expect(overrides() - overridesBefore).toBe(exp.returnsAsk ? 1 : 0);

  // delivery accounting: delivered rows grow exactly when the reference says the reflex acted
  const fired = firedFor("cell");
  const deliveredTotal = (exp1.delivered ? 1 : 0) + (exp2.delivered && occ === 2 ? 1 : 0);
  expect(fired.filter((r) => r.delivered)).toHaveLength(deliveredTotal);
  // Session allowances preserve shadow evidence; spent turn injects suppress repeat fires.
  const actsAgain = exp2.returnsBlock || exp2.returnsAsk || exp2.injects;
  expect(fired).toHaveLength(cell.state === "shadow" || cell.once === "session" ? occ : occ === 2 && !actsAgain ? 1 : occ);
  if (cell.state === "active" && cell.once === "session" && occ === 2) {
   expect(fired.at(-1)).toMatchObject({ shadow: true, delivered: false });
  }
  if (cell.state === "shadow") {
   expect(fired.every((r) => r.shadow && !r.delivered)).toBe(true);
  }
 }
}

const cells: Cell[] = [];
for (const event of EVENTS)
 for (const d of ACTIONS)
  for (const scope of SCOPES)
   for (const state of STATES)
    for (const once of ONCES) cells.push({ event, do: d, scope, state, once });

describe("reflex matrix", () => {
 for (const cell of cells) {
  test(`${cell.event} | ${cell.do} | ${cell.scope} | ${cell.state} | ${cell.once}`, async () => {
   await runCell(cell);
  });
 }
});
