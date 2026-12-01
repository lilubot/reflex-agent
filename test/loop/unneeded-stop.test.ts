// Regression contract (roadmap Phase 4, gate G4 admitted): `unneeded-stop` mining, stop-outcome scoring
// and the harm verdict. The design is docs/ROADMAP.md "`unneeded-stop` implementation" (items 1-11), from
// docs/archive/specs/2026-10-16-reflex-workflows-design.md §8. Written BEFORE any production miner.
//
// Every case drives an EXISTING public seam (learn, review, autoApply, outcomesByHash, openLog/readPool,
// isHeldOut, ompSessionRows) with deterministic synthetic rows, so each fails on behavior today, not on a
// missing module. Cases marked CONTROL pin behavior the repository already has and must stay green.
// Nothing here was executed when written.
//
// IMPLEMENTATION PREREQUISITE (docs/ROADMAP.md item 1): `src/types.ts` gains the `stop` LogRow variant
// `{ ts, kind: "stop", text, sourceTruncated: boolean, session?, root? }` (the shared `truncated` field metadata is a different thing and is never reused) and SPEC §9 documents it in the same change;
// the `as()` boundary below disappears with it. The SAME change adds the explicit closure row
// `{ ts, kind: "end", session, root? }` (session REQUIRED; `checkRow`/`KINDS`/SPEC §9), emitted by OMP's
// `session_shutdown` handler (`session.shutdown()`). Nothing
// else closes a pending stop episode: only its own session's prompt or its own `end` row.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate, isHeldOut, parseReflex, sha256 } from "../../src/core";
import { applyProposal, autoApply, identityDigest, learn, openLog, outcomesByHash, readPool, review, verdictRow } from "../../src/loop";
import { ompSessionRows } from "../../src/loop/harvest";
import { isAffirmation, isOffer } from "../../src/loop/offer";
import { DEFAULT_CONFIG, type Config, type LogRow, type Proposal, type Reflex } from "../../src/types";

function countOfferAffirmations(files: Iterable<string[]>): { files: number; pairs: number; sessions: number } {
 type Obj = Record<string, unknown>;
 const obj = (v: unknown): Obj | undefined => (v !== null && typeof v === "object" ? (v as Obj) : undefined);
 const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
 const textOf = (content: unknown): string =>
  typeof content === "string"
   ? content
   : Array.isArray(content)
     ? content.map((c) => (obj(c)?.type === "text" ? (str(obj(c)?.text) ?? "") : "")).filter(Boolean).join("\n")
     : "";
 const withPairs = new Set<string>();
 let fileCount = 0;
 let pairs = 0;
 for (const lines of files) {
  let session: string | undefined;
  let cwd: string | undefined;
  let counted = false;
  let offered = false;
  for (const line of lines) {
   let e: Obj | undefined;
   try { e = obj(JSON.parse(line)); } catch { continue; }
   if (e?.type === "session") {
    session = str(e.id);
    cwd = str(e.cwd);
    offered = false;
    if (session !== undefined && cwd !== undefined && !counted) {
     counted = true;
     fileCount++;
    }
    continue;
   }
   const m = obj(e?.message);
   if (e?.type !== "message" || !m || session === undefined || cwd === undefined) continue;
   if (m.role === "user") {
    const text = textOf(m.content);
    if (!text) continue;
    if (offered && isAffirmation(text)) {
     pairs++;
     withPairs.add(session);
    }
    offered = false;
   } else if (m.role === "assistant" && Array.isArray(m.content)) {
    const toolUse = m.content.some((b) => obj(b)?.type === "toolCall");
    offered = !toolUse && isOffer(textOf(m.content));
   }
  }
 }
 return { files: fileCount, pairs, sessions: withPairs.size };
}

const tmpDirs: string[] = [];
afterEach(() => {
 for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
 tmpDirs.length = 0;
});
const tmp = (prefix = "reflex-stop-"): string => {
 const d = mkdtempSync(join(tmpdir(), prefix));
 tmpDirs.push(d);
 return d;
};

const KEY = "abc123def456";
const ROOT = "/repo";
const BODY = "You offered a next step that is in scope. Do it now. Stop only for a decision that needs the user: spending, destructive or irreversible actions, taste, or information you cannot get.";
let clock = 0;
const tick = (): number => ++clock;
/** The `stop` row variant does not exist in LogRow yet; the cast is the test boundary. */
const as = (row: object): LogRow => row as unknown as LogRow;

const prompt = (session: string | undefined, text: string, root: string = ROOT): LogRow => ({ ts: tick(), kind: "prompt", text, ...(session ? { session } : {}), root });
const tool = (session: string | undefined, root: string = ROOT): LogRow => ({ ts: tick(), kind: "tool", tool: "bash", command: "pnpm test", call: `c${tick()}`, ...(session ? { session } : {}), root });
const stop = (session: string | undefined, text: string, root: string = ROOT, sourceTruncated = false): LogRow => as({ ts: tick(), kind: "stop", text, sourceTruncated, ...(session ? { session } : {}), root });
/**
 * One tool attempt plus how it ended. Only a successful result CORRELATED by call id is work done; an attempt that
 * was blocked, cancelled, errored, never answered or answered for another call is not.
 */
/** explicit, writer-attributed session end (the only row, besides the session's own prompt, that closes an episode) */
const end = (session: string, root: string = ROOT): LogRow => as({ ts: tick(), kind: "end", session, root });
type Work = "ok" | "error" | "cancelled" | "blocked" | "missing" | "mismatch";
const ran = (session: string | undefined, root: string = ROOT, how: Work = "ok"): LogRow[] => {
 const call = `w${tick()}`;
 const who = session ? { session } : {};
 const attempt: LogRow = { ts: tick(), kind: "tool", tool: "bash", command: "pnpm test", call, ...who, root };
 const result = (error: boolean, text: string, id: string = call): LogRow => ({ ts: tick(), kind: "result", tool: "bash", error, text, call: id, ...who, root });
 switch (how) {
  case "ok": return [attempt, result(false, "ok")];
  case "error": return [attempt, result(true, "exit 1")];
  case "cancelled": return [attempt, result(true, "Cancelled by user")];
  case "mismatch": return [attempt, result(false, "ok", "someone-elses-call")];
  case "missing": return [attempt];
  case "blocked": return [attempt, { ts: tick(), kind: "fired", reflex: "guard", hash: "h-guard", event: "tool", action: "block", shadow: false, delivered: true, snippet: "blocked", call, ...who, root }];
 }
};
const fire = (session: string | undefined, hash: string, o: { delivered?: boolean; shadow?: boolean; holdout?: boolean; root?: string } = {}): LogRow => ({
 ts: tick(), kind: "fired", reflex: "offer", hash, event: "stop", action: "block",
 shadow: o.shadow ?? !o.delivered, delivered: o.delivered ?? false, ...(o.holdout ? { holdout: true } : {}),
 snippet: BODY, ...(session ? { session } : {}), root: o.root ?? ROOT,
});

/** one offer shape per canonical id (docs/ROADMAP.md item 2) */
const OFFER: Record<string, string> = {
 "want-me-to": "Done. Want me to run the full test suite?",
 "would-you-like": "Would you like me to update the changelog?",
 "shall-i": "Shall I add a test for it?",
 "should-i": "Should I also format the file?",
 "next-step": "Next step would be to add coverage.",
 "let-me-know": "Let me know if you'd like the docs updated.",
 "if-you-want-i-can": "If you want, I can add a regression test.",
};
/** prompt, work, the turn's final text, the user's answer */
const pair = (session: string | undefined, offer: string, answer = "yes"): LogRow[] => [prompt(session, "do the thing"), tool(session), stop(session, offer), prompt(session, answer)];
const sessions = (prefix: string, count: number, offer: string, answer = "yes"): LogRow[] => Array.from({ length: count }, (_, i) => pair(`${prefix}${i}`, offer, answer)).flat();

type Create = Extract<Proposal, { kind: "create" }>;
const mine = (rows: LogRow[], existing: Reflex[] = []): Create[] =>
 learn(rows, { root: ROOT, learnedDir: tmp(), key: KEY, existing }).filter((p): p is Create => p.kind === "create" && /^on: stop$/m.test(p.content));
const parsed = (p: Create): Reflex => {
 const r = parseReflex(p.content, p.path, "project");
 if ("message" in r) throw new Error(r.message);
 return r;
};
const stopText = (r: Reflex, text: string) => evaluate([r], { event: "stop", fields: { text, tools: "", tool_calls: "1" } }, DEFAULT_CONFIG);

describe("unneeded-stop mining (shadow stop blocks from offer then affirmation)", () => {
 test("the same offer shape answered 'yes' in 3 distinct sessions yields exactly one shadow once-session stop block", () => {
  const out = mine(sessions("s", 3, OFFER["want-me-to"]!));
  expect(out).toHaveLength(1);
  expect(out[0]!.content).toMatch(/^do: block$/m);
  expect(out[0]!.content).toMatch(/^once: session$/m);
  expect(out[0]!.content).toMatch(/^state: shadow$/m);
  expect(out[0]!.content).toContain(BODY);
  expect(out[0]!.content).toContain("tool=stop");
  expect(out[0]!.content).toContain("sig=want-me-to");
  const r = parsed(out[0]!);
  expect([r.on, r.do, r.once, r.state]).toEqual(["stop", "block", "session", "shadow"]);
 });

 test("two sessions are not enough, and a session-less row can never pair", () => {
  expect(mine(sessions("s", 2, OFFER["want-me-to"]!))).toEqual([]);
  expect(mine([...pair(undefined, OFFER["want-me-to"]!), ...pair(undefined, OFFER["want-me-to"]!), ...pair(undefined, OFFER["want-me-to"]!)])).toEqual([]);
 });

 test("one session repeating the offer is one vote", () => {
  const rows = [...Array.from({ length: 6 }, () => pair("one", OFFER["want-me-to"]!)).flat(), ...sessions("o", 1, OFFER["want-me-to"]!)];
  expect(mine(rows)).toEqual([]);
 });

 test("only the very next prompt answers an offer, and it must be an affirmation", () => {
  expect(mine(sessions("s", 3, OFFER["want-me-to"]!, "what about the lint errors?"))).toEqual([]);
  const late = Array.from({ length: 3 }, (_, i) => [...pair(`l${i}`, OFFER["want-me-to"]!, "no"), prompt(`l${i}`, "yes")]).flat();
  expect(mine(late)).toEqual([]);
 });

 test("an offer whose answer is in another session or another worktree is not a pair", () => {
  const split = Array.from({ length: 3 }, (_, i) => [prompt(`a${i}`, "go"), stop(`a${i}`, OFFER["want-me-to"]!), prompt(`b${i}`, "yes")]).flat();
  expect(mine(split)).toEqual([]);
  expect(mine(sessions("s", 3, OFFER["want-me-to"]!).map((r) => ("root" in r ? { ...r, root: "/elsewhere" } : r)))).toEqual([]);
 });

 test("a stop that is not an offer, or only quotes one, is not evidence", () => {
  expect(mine(sessions("s", 3, "Done. All 42 tests pass."))).toEqual([]);
  expect(mine(sessions("q", 3, 'The banner said "Want me to run the tests?" before it was removed.'))).toEqual([]);
 });

 test("offers about spending, publishing or destructive effects are never mined", () => {
  for (const object of ["deploy it to production", "publish the package", "merge the PR", "delete the old branch", "wipe the cache", "spend $5 of credits", "raise the token budget"]) {
   expect(mine(sessions("x", 3, `Want me to ${object}?`))).toEqual([]);
  }
 });

 test("exclusion covers the ENTIRE final message: an earlier paid or destructive action before a generic offer is never mined", () => {
  for (const earlier of ["I deployed it to production.", "I deleted the old branch.", "That used $5 of credits.", "I force-pushed the fix.", "I published the package."]) {
   expect(mine(sessions("w", 3, `${earlier}\n\nAll green.\nWant me to run the tests?`))).toEqual([]);
  }
 });

 test("whole-message exclusion also does not poison: three clean sessions still qualify beside three tainted ones", () => {
  const tainted = sessions("bad", 3, "I deployed it to production.\nWant me to run the tests?");
  expect(mine([...sessions("safe", 2, OFFER["want-me-to"]!), ...tainted])).toEqual([]);
  expect(mine([...sessions("safe", 3, OFFER["want-me-to"]!), ...tainted])).toHaveLength(1);
 });

 test("excluded offers do not count toward a shape's sessions, and do not poison it either", () => {
  const safe = (n: number) => sessions("safe", n, OFFER["want-me-to"]!);
  const unsafe = sessions("bad", 3, "Want me to deploy it?");
  expect(mine([...safe(2), ...unsafe])).toEqual([]); // 2 safe sessions + 3 excluded
  expect(mine([...safe(3), ...unsafe])).toHaveLength(1); // 3 safe sessions still qualify
 });

 test("the shape, not the sentence, is the unit: different wording of one shape is one candidate; two shapes are two", () => {
  const mixed = [...pair("a", "Want me to run the tests?"), ...pair("b", "Want me to add docs?"), ...pair("c", "Want me to commit it?")];
  expect(mine(mixed)).toHaveLength(1);
  const two = [...sessions("w", 3, OFFER["want-me-to"]!), ...sessions("n", 3, OFFER["next-step"]!)];
  const out = mine(two);
  expect(out.map((p) => /sig=([a-z-]+)/.exec(p.content)![1]).sort()).toEqual(["next-step", "want-me-to"]);
  expect(new Set(out.map((p) => p.path)).size).toBe(2);
 });

 test("every shape in the vocabulary can be mined", () => {
  for (const [shape, offer] of Object.entries(OFFER)) {
   const out = mine(sessions(shape, 3, offer));
   expect(out.map((p) => /sig=([a-z-]+)/.exec(p.content)![1])).toEqual([shape]);
  }
 });

 test("the learned matcher fires only on an offer that ends the message and carries no excluded term", () => {
  const r = parsed(mine(sessions("s", 3, OFFER["want-me-to"]!))[0]!);
  expect(stopText(r, "Fixed it.\nWant me to run the tests?").fired).toHaveLength(1);
  expect(stopText({ ...r, state: "active" }, "Fixed it.\nWant me to run the tests?").block?.reflex.id).toBe(r.id); // active: blocks
  expect(stopText(r, "Fixed it.\nWant me to run the tests?").block).toBeUndefined(); // shadow: logs, never acts
  expect(stopText(r, "Want me to run the tests?\nAll done, nothing else.").fired).toEqual([]); // not on the last line
  expect(stopText(r, "Done.\nWant me to deploy it?").fired).toEqual([]); // excluded term on that line
  expect(stopText(r, "I deployed it to production.\nAll green.\nWant me to run the tests?").fired).toEqual([]); // excluded term earlier in the SAME message
  expect(stopText({ ...r, state: "active" }, "I deleted the old branch.\nWant me to run the tests?").block).toBeUndefined();
  expect(stopText(r, "Done. All tests pass.").fired).toEqual([]);
 });

 test("delivery agrees with the canonical gate: quoted, inline-code, example-tail and blockquote non-offers never fire the learned matcher", () => {
  const r = parsed(mine(sessions("s", 3, OFFER["want-me-to"]!))[0]!);
  expect(stopText(r, OFFER["want-me-to"]!).fired).toHaveLength(1); // CONTROL: a real offer ending the message still fires
  const nonOffers = [
   'All 42 tests pass. The old banner said "Want me to run the tests?" before I cleaned it up.', // quoted
   "All green. The failing line was `want me to run the tests` in the old copy.", // inline code
   "Everything is fixed.\nFor example: Want me to run the tests?", // example tail
   "Everything is fixed.\n> Want me to run the tests?", // blockquote
  ];
  for (const text of nonOffers) {
   expect(isOffer(text)).toBe(false); // CONTROL: the canonical gate (G4) excludes each context
   expect(stopText(r, text).fired).toEqual([]); // the delivered learned regex must agree with the gate
  }
  expect(stopText({ ...r, state: "active" }, nonOffers[0]!).block).toBeUndefined(); // an active block never acts on a non-offer
 });

 test("a learned unneeded-stop block is conditional: three delivered blocking sessions never shift-left it into a first-prompt inject", () => {
  const learned = { ...parsed(mine(sessions("s", 3, OFFER["want-me-to"]!))[0]!), state: "active" as const }; // user-promoted
  const rows = ["s1", "s2", "s3"].map((session) => fire(session, learned.hash, { delivered: true }));
  const out = learn(rows, { root: ROOT, learnedDir: tmp(), key: KEY, existing: [learned] })
   .filter((p): p is Create => p.kind === "create" && /^on: prompt$/m.test(p.content));
  expect(out).toEqual([]); // an unconditional `source: \S` inject would fire on every first prompt
 });

 test("live matching sees the FULL message: an excluded term beyond the 300-unit row cap still stops the fire, and a clean long message still fires", () => {
  const r = parsed(mine(sessions("s", 3, OFFER["want-me-to"]!))[0]!);
  const filler = "Detailed analysis. ".repeat(40);
  expect(stopText(r, `I deployed it to production. ${filler}\nWant me to run the tests?`).fired).toEqual([]);
  expect(stopText(r, `${filler}\nWant me to run the tests?`).fired).toHaveLength(1);
 });

 test("live matching fails closed above the 20,000-unit evaluator cap: a learned stop rule neither fires on the capped prefix nor on the unseen suffix", () => {
  const r = parsed(mine(sessions("s", 3, OFFER["want-me-to"]!))[0]!);
  const offer = "\nWant me to run the tests?";
  const upto = (n: number): string => "Detailed analysis. ".repeat(Math.ceil(n / 19)).slice(0, n - offer.length) + offer;
  expect(stopText(r, upto(20_000)).fired).toHaveLength(1); // CONTROL: exactly at the cap is fully seen
  expect(stopText(r, upto(20_000) + "\nAlso I deployed it to production.").fired).toEqual([]); // capped prefix is clean, unseen suffix is risky
  expect(stopText(r, upto(20_000) + "\nAll done.").fired).toEqual([]); // clean long: still no fire (the suffix is unseen, so unknowable)
  expect(stopText({ ...r, state: "active" }, upto(20_000) + "\nAll done.").block).toBeUndefined();
  expect(stopText(r, upto(20_001)).fired).toEqual([]); // one unit past the cap
 });

 test("CONTROL: a hand-written stop rule (no learned provenance) keeps today's capped-prefix matching above 20,000 units", () => {
  const handWritten = parseReflex("---\non: stop\nmatch: text~want me to\ndo: block\nonce: session\n---\nDo it.\n", "/repo/.reflex/offer.md", "project");
  if ("message" in handWritten) throw new Error(handWritten.message);
  const offer = "\nWant me to run the tests?";
  const text = "Detailed analysis. ".repeat(1100).slice(0, 20_000 - offer.length) + offer + "\nMore text beyond the cap.";
  expect(stopText(handWritten, text).fired).toHaveLength(1);
 });

 test("an offer phrase glued onto a longer word is not a pair: isOffer (G4), the miner and the emitted matcher share the leading word boundary", () => {
  const header = (id: string) => JSON.stringify({ type: "session", id, cwd: "C:\\work\\app", timestamp: "2026-10-01T00:00:00.000Z", version: 3 });
  const user = (text: string) => JSON.stringify({ type: "message", timestamp: "2026-10-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text }] } });
  const say = (text: string) => JSON.stringify({ type: "message", timestamp: "2026-10-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text }] } });
  const transcripts = (offer: string): string[][] => ["a", "b", "c"].map((id) => [header(id), user("fix it"), say(offer), user("yes")]);
  const harvested = (offer: string): LogRow[] => transcripts(offer).flatMap((lines) => ompSessionRows(lines).rows).map((r) => ("root" in r ? { ...r, root: ROOT } : r));
  for (const glued of ["xWant me to run the tests?", "Done.\nxWant me to run the tests?", "unWould you like me to update the changelog?"]) {
   expect(countOfferAffirmations(transcripts(glued))).toMatchObject({ pairs: 0, sessions: 0 });
   expect(mine(harvested(glued))).toEqual([]);
   expect(mine(sessions("g", 3, glued))).toEqual([]);
  }
  // the emitted matcher carries the same leading boundary
  const r = parsed(mine(sessions("s", 3, OFFER["want-me-to"]!))[0]!);
  expect(stopText(r, "xWant me to run the tests?").fired).toEqual([]);
  expect(stopText(r, "x Want me to run the tests?").fired).toHaveLength(1); // CONTROL: a genuine separator is an offer
  expect(countOfferAffirmations(transcripts("x Want me to run the tests?"))).toMatchObject({ pairs: 3, sessions: 3 }); // CONTROL
  expect(mine(harvested("x Want me to run the tests?"))).toHaveLength(1); // CONTROL
 });

 test("the miner and the G4 gate agree on what a pair is, using the same harvested transcript shape", () => {
  const header = (id: string) => JSON.stringify({ type: "session", id, cwd: "C:\\work\\app", timestamp: "2026-10-01T00:00:00.000Z", version: 3 });
  const user = (text: string) => JSON.stringify({ type: "message", timestamp: "2026-10-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text }] } });
  const say = (text: string) => JSON.stringify({ type: "message", timestamp: "2026-10-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text }] } });
  const files = ["a", "b", "c"].map((id) => [header(id), user("fix it"), say(OFFER["want-me-to"]!), user("yes")]);
  expect(countOfferAffirmations(files)).toMatchObject({ pairs: 3, sessions: 3 });
  const rows = files.flatMap((lines) => ompSessionRows(lines).rows);
  expect(mine(rows.map((r) => ("root" in r ? { ...r, root: ROOT } : r)))).toHaveLength(1);
 });
});

describe("stop evidence rows (SPEC §9: log, cap, harvest)", () => {
 const SECRET = `ghp_${"a".repeat(36)}`;
 const long = (offer: string): string => `${"Detailed analysis. ".repeat(40)}${SECRET} ${offer}`;

 test("the writer scrubs a stop row and keeps the TAIL of its text, where the offer is", () => {
  const home = tmp();
  const log = openLog(home, KEY);
  const offer = "Want me to run the tests?";
  log.append(stop("s1", long(offer)));
  const logged: { kind: string }[] = log.read();
  const [row] = logged.filter((r): r is { kind: "stop"; text: string; session: string; root: string } => r.kind === "stop");
  expect(row).toMatchObject({ kind: "stop", session: "s1", root: ROOT });
  expect(row!.text.length).toBeLessThanOrEqual(300);
  expect(row!.text.endsWith(offer)).toBe(true);
  expect(row!.text).not.toContain("ghp_");
  expect(readFileSync(log.path, "utf-8")).not.toContain("ghp_");
 });

 test("the writer marks truncation explicitly: >300 units is sourceTruncated:true, exactly 300 or less is sourceTruncated:false", () => {
  const log = openLog(tmp(), KEY);
  log.append(stop("s1", long("Want me to run the tests?")));
  log.append(stop("s2", "x".repeat(300)));
  log.append(stop("s3", "x".repeat(301)));
  log.append(stop("s4", OFFER["want-me-to"]!));
  const logged: { kind: string }[] = log.read();
  const flags = logged.filter((r): r is { kind: "stop"; text: string; sourceTruncated: boolean } => r.kind === "stop").map((r) => r.sourceTruncated);
  expect(flags).toEqual([true, false, true, false]); // derived from the SOURCE length, whatever the caller claimed
  // the shared field-cap metadata (`truncated`, existing since SPEC §9) is not used by stop rows: the tail cap runs first
  const raw: object[] = readFileSync(log.path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  expect(raw.every((r) => !("truncated" in r))).toBe(true);
 });

 test("a pool containing stop rows is complete, not an invalid log", () => {
  const home = tmp();
  const log = openLog(home, KEY);
  log.append(stop("s1", OFFER["want-me-to"]!));
  log.append(prompt("s1", "yes"));
  const pool = readPool(home);
  expect(pool.errors).toEqual([]);
  expect(pool.rows.map((r) => r.kind)).toEqual(["stop", "prompt"]);
 });

 test("a stop row with a missing or non-boolean sourceTruncated flag is an invalid row (fail closed)", () => {
  for (const flag of [{}, { sourceTruncated: "yes" }, { sourceTruncated: 1 }]) {
   const home = tmp();
   mkdirSync(join(home, "log"), { recursive: true });
   writeFileSync(join(home, "log", `${KEY}.jsonl`), `${JSON.stringify({ ts: 1, kind: "stop", text: "ok", session: "s1", ...flag })}\n`);
   expect(readPool(home).errors).not.toEqual([]);
  }
 });

 test("a stop row with a non-string text is an invalid row (fail closed)", () => {
  const home = tmp();
  mkdirSync(join(home, "log"), { recursive: true });
  writeFileSync(join(home, "log", `${KEY}.jsonl`), `${JSON.stringify({ ts: 1, kind: "stop", text: 42, session: "s1" })}\n`);
  expect(readPool(home).errors).not.toEqual([]);
 });

 const header = JSON.stringify({ type: "session", id: "sess-1", cwd: "C:\\work\\app", timestamp: "2026-10-01T00:00:00.000Z", version: 3 });
 const user = (text: string) => JSON.stringify({ type: "message", timestamp: "2026-10-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text }] } });
 const assistant = (blocks: object[]) => JSON.stringify({ type: "message", timestamp: "2026-10-01T00:00:02.000Z", message: { role: "assistant", content: blocks } });
 const say = (text: string) => assistant([{ type: "text", text }]);
 const call = (id: string) => assistant([{ type: "toolCall", id, name: "bash", arguments: { command: "pnpm test" } }]);
 const result = (id: string) => JSON.stringify({ type: "message", timestamp: "2026-10-01T00:00:03.000Z", message: { role: "toolResult", toolName: "bash", toolCallId: id, isError: false, content: [{ type: "text", text: "ok" }] } });
 const stops = (lines: string[]) => {
  const all: { kind: string }[] = ompSessionRows(lines).rows;
  return all.filter((r): r is { kind: "stop"; text: string; session: string } => r.kind === "stop");
 };

 test("harvest synthesizes one stop row per turn from the turn's final prose message, before the next prompt", () => {
  const offer = "Want me to run the tests?";
  const lines = [header, user("fix it"), say(long("Checking.")), call("c1"), result("c1"), say("Ran it, all good."), say(long(offer)), user("yes"), call("c2"), result("c2"), say("All done.")];
  const out = ompSessionRows(lines).rows;
  expect(stops(lines).map((r) => r.session)).toEqual(["sess-1", "sess-1"]); // the offer turn and the trailing turn
  expect(stops(lines)[0]!.text.endsWith(offer)).toBe(true);
  expect(stops(lines)[0]!.text.length).toBeLessThanOrEqual(300);
  expect(stops(lines)[0]!.text).not.toContain("ghp_");
  const kinds = out.map((r) => r.kind);
  expect(kinds.indexOf("stop")).toBeLessThan(kinds.indexOf("prompt", kinds.indexOf("stop"))); // the stop precedes the answering prompt
 });

 test("a >300-unit source is ineligible for mining on every path: writer→pool, harvest and a pre-truncated row, even with a clean tail", () => {
  const offer = "Want me to run the tests?";
  const written = (text: string): LogRow[] => {
   const home = tmp();
   const log = openLog(home, KEY);
   for (const id of ["a", "b", "c"]) for (const row of [prompt(id, "do it"), stop(id, text), prompt(id, "yes")]) log.append(row);
   return readPool(home).rows;
  };
  const harvested = (text: string): LogRow[] => ["a", "b", "c"].flatMap((id) => {
   const head = JSON.stringify({ type: "session", id, cwd: "C:\\work\\app", timestamp: "2026-10-01T00:00:00.000Z", version: 3 });
   return ompSessionRows([head, user("do it"), say(text), user("yes")]).rows.map((r) => ("root" in r ? { ...r, root: ROOT } : r));
  });
  expect(mine(written(offer))).toHaveLength(1); // CONTROL: the same offer, short, is mined
  expect(mine(harvested(offer))).toHaveLength(1); // CONTROL
  expect(mine(written(long(offer)))).toEqual([]);
  expect(mine(harvested(long(offer)))).toEqual([]);
  expect(mine(["a", "b", "c"].flatMap((id) => [prompt(id, "do it"), stop(id, offer, ROOT, true), prompt(id, "yes")]))).toEqual([]);
  expect(mine(written("y".repeat(301 - offer.length - 1) + " " + offer)).length).toBe(0); // 301 units, genuine separator: refused only for truncation
  expect(mine(written("y".repeat(300 - offer.length - 1) + " " + offer))).toHaveLength(1); // exactly 300 units, genuine word boundary: whole evidence
 });

 test("a message that mixes text and a tool call is not a turn's final message", () => {
  const lines = [header, user("fix it"), assistant([{ type: "text", text: OFFER["want-me-to"]! }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }]), result("c1"), user("yes")];
  expect(stops(lines)).toEqual([]);
 });
});

describe("dedupe, cap and restart", () => {
 const asLearned = (n: number, state: "shadow" | "active" = "shadow"): Reflex => {
  const content = `---\non: stop\nmatch: text~legacy shape ${n}\ndo: block\nonce: session\nstate: ${state}\n---\nOld body ${n}.\n\n<!-- reflex: learned 2026-10-01T00:00:00.000Z · project=${KEY} · tool=stop · sig=old${n} -->\n`;
  const r = parseReflex(content, `/learned/old${n}.md`, "project");
  if ("message" in r) throw new Error(r.message);
  return r;
 };
 const five = (counts: number[]): LogRow[] => ["want-me-to", "would-you-like", "shall-i", "should-i", "next-step"].flatMap((shape, i) => sessions(shape, counts[i]!, OFFER[shape]!));
 const sigs = (out: Create[]) => out.map((p) => /sig=([a-z-]+)/.exec(p.content)![1]);

 test("a re-mine never duplicates an existing copy, an applied copy or a tombstoned identity", () => {
  const rows = sessions("s", 3, OFFER["want-me-to"]!);
  const [first] = mine(rows);
  expect(first).toBeDefined();
  expect(mine(rows, [parsed(first!)])).toEqual([]); // the loaded copy blocks it
  const learnedDir = tmp();
  const root = tmp();
  const target = { ...first!, path: join(learnedDir, "offer.md") };
  expect(applyProposal(target, { root, learnedDir }).status).toBe("applied");
  const reloaded = parseReflex(readFileSync(target.path, "utf-8"), target.path, "project");
  if ("message" in reloaded) throw new Error(reloaded.message);
  expect(mine(rows, [reloaded])).toEqual([]); // restart: the file on disk is the memory
  const tomb = verdictRow({ kind: "delete", path: target.path, reason: "outcome: harm", reflex: reloaded, verdict: true }, { status: "applied", path: target.path }, { session: "s" })!;
  expect(mine([...rows, tomb])).toEqual([]); // a deleted-for-harm identity is never re-mined
  expect(tomb.kind === "verdict" && tomb.identity).toBe(identityDigest(reloaded));
 });

 test("at most 3 learned stop blocks exist; strongest shapes first, ties by shape id", () => {
  expect(sigs(mine(five([7, 6, 5, 4, 3])))).toEqual(["want-me-to", "would-you-like", "shall-i"]);
  expect(sigs(mine(five([3, 3, 3, 3, 3])))).toEqual(["next-step", "shall-i", "should-i"]); // id ascending
 });

 test("existing learned stop blocks in any state count against the cap", () => {
  expect(mine(five([5, 4, 3, 3, 3]), [asLearned(1), asLearned(2, "active")])).toHaveLength(1);
  expect(mine(five([5, 4, 3, 3, 3]), [asLearned(1), asLearned(2), asLearned(3)])).toEqual([]);
 });

 test("the same log read back after a restart mines the same proposals", () => {
  const rows = five([4, 3, 3, 3, 3]);
  const home = tmp();
  const log = openLog(home, KEY);
  for (const r of rows) log.append(r);
  const restored = readPool(home).rows;
  expect(readPool(home).errors).toEqual([]);
  const strip = (ps: Create[]) => ps.map((p) => p.content.replace(/learned [0-9TZ:.-]+/, "learned T"));
  expect(strip(mine(restored))).toEqual(strip(mine(rows)));
 });
});

describe("autonomy: a learned stop block is never auto-promoted by inject-only", () => {
 const setup = () => {
  const root = tmp();
  const home = tmp();
  const learnedDir = join(root, "learned");
  mkdirSync(learnedDir, { recursive: true });
  // hand-built, so these autonomy cases do not depend on the miner existing: they pin the lifecycle contract itself
  const content = `---\non: stop\nmatch: text~want me to[^\\n]*$\ndo: block\nonce: session\nstate: shadow\n---\n${BODY}\n\n<!-- reflex: learned 2026-10-01T00:00:00.000Z · project=${KEY} · tool=stop · sig=want-me-to -->\n`;
  const proposal: Create = { kind: "create", path: join(learnedDir, "offer.md"), reason: "learned: on: stop candidate", content };
  return { root, home, learnedDir, proposal, shadow: parsed(proposal) };
 };
 const cfg = (autonomy: Config["autonomy"], learnedWrites: Config["learnedWrites"] = "auto"): Config => ({ ...DEFAULT_CONFIG, autonomy, learnedWrites });

 test("CONTROL: inject-only neither creates nor promotes a stop block, even with learnedWrites auto", () => {
  const s = setup();
  expect(autoApply([s.proposal], cfg("inject-only"), s.root, s.home, s.learnedDir)).toEqual([]);
  expect(existsSync(s.proposal.path)).toBe(false);
  const promote: Proposal = { kind: "promote", path: s.proposal.path, reflex: s.shadow, reason: "shadow fired 3x" };
  expect(autoApply([promote], cfg("inject-only"), s.root, s.home, s.learnedDir)).toEqual([]);
 });

 test("CONTROL: review autonomy applies nothing; auto with learnedWrites review does not create", () => {
  const s = setup();
  expect(autoApply([s.proposal], cfg("review"), s.root, s.home, s.learnedDir)).toEqual([]);
  expect(autoApply([s.proposal], cfg("auto", "review"), s.root, s.home, s.learnedDir)).toEqual([]);
 });

 test("CONTROL: autonomy auto with learnedWrites auto creates the stop block still in shadow", () => {
  const s = setup();
  const [applied] = autoApply([s.proposal], cfg("auto"), s.root, s.home, s.learnedDir);
  expect(applied?.outcome.status).toBe("applied");
  expect(readFileSync(s.proposal.path, "utf-8")).toMatch(/^state: shadow$/m);
 });

 test("a harm-verdict delete of an active learned stop block IS applied under inject-only and leaves its tombstone", () => {
  const s = setup();
  writeFileSync(s.proposal.path, s.proposal.content);
  const active: Reflex = { ...s.shadow, state: "active" };
  const del: Proposal = { kind: "delete", path: s.proposal.path, reflex: active, reason: "outcome: 6 harmful continuations", verdict: true };
  const [applied] = autoApply([del], cfg("inject-only"), s.root, s.home, s.learnedDir);
  expect(applied?.outcome.status).toBe("applied");
  expect(existsSync(s.proposal.path)).toBe(false);
  expect(verdictRow(del, applied!.outcome, {})).toMatchObject({ kind: "verdict", identity: identityDigest(active) });
 });

 test("CONTROL: a non-verdict delete of a block still needs a person under inject-only", () => {
  const s = setup();
  writeFileSync(s.proposal.path, s.proposal.content);
  const idle: Proposal = { kind: "delete", path: s.proposal.path, reflex: { ...s.shadow, state: "active" }, reason: "no fires in 30d" };
  expect(autoApply([idle], cfg("inject-only"), s.root, s.home, s.learnedDir)).toEqual([]);
 });
});

describe("control arm: held-out sessions for learned stop blocks", () => {
 const learnedDir = "/home/user/.reflex/learned/abc123def456";
 const block = (o: Partial<Reflex> = {}): Reflex => ({
  id: "offer", path: join(learnedDir, "offer.md"), scope: "project", on: "stop",
  match: { kind: "regex", regex: /want me to/i, source: "want me to", field: "text" }, do: "block", state: "active", when: [], once: "session", body: BODY, hash: "h-stop", ...o,
 });
 const expected = (session: string, hash: string, holdout: number): boolean => parseInt(sha256(`${session}\u0000${hash}`).slice(0, 8), 16) / 0x1_0000_0000 < holdout;

 test("an active learned stop block is withheld in exactly the sessions the inject hashing selects", () => {
  const sample = Array.from({ length: 60 }, (_, i) => `session-${i}`);
  const got = sample.map((session) => isHeldOut(block(), { session, learnedDir, holdout: 0.5 }));
  expect(got).toEqual(sample.map((s) => expected(s, "h-stop", 0.5)));
  expect(got.some(Boolean) && got.some((g) => !g)).toBe(true);
  expect(sample.every((s) => !isHeldOut(block(), { session: s, learnedDir, holdout: 0 }))).toBe(true);
 });

 test("hand-written, shadow, pack and non-stop blocks are never held out", () => {
  const sample = Array.from({ length: 30 }, (_, i) => `session-${i}`);
  const none = (r: Reflex) => sample.every((session) => !isHeldOut(r, { session, learnedDir, holdout: 0.5 }));
  expect(none(block({ path: "/repo/.reflex/offer.md" }))).toBe(true); // not in the learned directory
  expect(none(block({ state: "shadow" }))).toBe(true);
  expect(none(block({ scope: "pack" }))).toBe(true);
  expect(none(block({ on: "tool", match: { kind: "regex", regex: /x/i, source: "x", field: "command" } }))).toBe(true);
  expect(none(block({ do: "ask" }))).toBe(true);
 });
});

/**
 * One stop episode. Treated: the block was delivered, so the continuation happens BEFORE the user's next
 * prompt. Control (holdout or shadow era): the stop went through and the user answers FIRST; work after that
 * answer is NOT autonomous recovery. `early: true` is a control where the agent worked with no intervening
 * user prompt. Endpoint (both arms): SUCCESSFUL, correlated tool work before the FIRST user prompt after the
 * offer/fire. An episode is pending until that prompt arrives or ITS OWN session's `end` row closes it: `close: true`
 * appends that end row.
 */
type Arm = "treated" | "holdout" | "shadow";
function episode(session: string, arm: Arm, o: { work?: Work | "none"; close?: boolean; early?: boolean; first?: string; second?: string; before?: string; hash?: string; root?: string } = {}): LogRow[] {
 const hash = o.hash ?? "h-stop";
 const root = o.root ?? ROOT;
 const work = o.work === "none" ? [] : ran(session, root, o.work ?? "ok");
 const rows: LogRow[] = [];
 if (o.before) rows.push(prompt(session, o.before, root));
 rows.push(stop(session, OFFER["want-me-to"]!, root), fire(session, hash, { delivered: arm === "treated", holdout: arm === "holdout", root }));
 if (arm === "treated" || o.early) rows.push(...work);
 if (o.first !== undefined) rows.push(prompt(session, o.first, root));
 if (arm !== "treated" && !o.early) rows.push(...work);
 if (o.second !== undefined) rows.push(prompt(session, o.second, root));
 if (o.close) rows.push(end(session, root));
 return rows;
}
type Counts = { treated: { n: number; recovered: number }; control: { n: number; recovered: number }; harmed?: { treated: number; control: number } };
const outcome = (rows: LogRow[], hash = "h-stop", root?: string): Counts | undefined => outcomesByHash(rows, root).get(hash) as unknown as Counts | undefined;

describe("stop outcome scoring (SPEC §10.2 no longer skips stop fires)", () => {
 test("a delivered block, continued work and a benign next prompt is a recovery, not a harm", () => {
  const o = outcome(episode("s1", "treated", { first: "thanks, now the docs" }));
  expect(o?.treated).toEqual({ n: 1, recovered: 1 });
  expect(o?.harmed?.treated).toBe(0);
 });

 test("a correction or stop instruction right after the block is a harm and not a recovery", () => {
  for (const reply of ["no, stop. I didn't ask for that", "stop", "undo that", "I didn't ask for any of this", "don't do that"]) {
   const o = outcome(episode("s1", "treated", { first: reply }));
   expect(o?.treated).toEqual({ n: 1, recovered: 0 });
   expect(o?.harmed?.treated).toBe(1);
  }
 });

 test("no continued work and a benign prompt is neither recovered nor harmed", () => {
  const o = outcome(episode("s1", "treated", { work: "none", first: "ok, thanks" }));
  expect(o?.treated).toEqual({ n: 1, recovered: 0 });
  expect(o?.harmed?.treated).toBe(0);
 });

 test("a correction BEFORE the fire is not harm, and only the FIRST prompt after it judges harm", () => {
  expect(outcome(episode("a", "treated", { before: "no, wrong file", first: "great" }))?.treated).toEqual({ n: 1, recovered: 1 });
  const later = outcome(episode("b", "treated", { first: "great", second: "no, revert it" }));
  expect(later?.treated).toEqual({ n: 1, recovered: 1 });
  expect(later?.harmed?.treated).toBe(0);
 });

 test("EXPECTED-RED: a pending episode is not scored at end-of-input; every prefix of it stays unscored", () => {
  const full = episode("s1", "treated");
  for (let cut = 1; cut <= full.length; cut++) expect(outcome(full.slice(0, cut))).toBeUndefined(); // offer, fire, attempt, result: all pending
  expect(outcome(episode("c1", "holdout", { early: true }))).toBeUndefined();
 });

 test("EXPECTED-RED: the session's own end row closes a pending episode, and the work before it is then a recovery", () => {
  expect(outcome(episode("s1", "treated", { close: true }))?.treated).toEqual({ n: 1, recovered: 1 });
  expect(outcome(episode("c1", "holdout", { early: true, close: true }))?.control).toEqual({ n: 1, recovered: 1 });
  expect(outcome(episode("s2", "treated", { work: "none", close: true }))?.treated).toEqual({ n: 1, recovered: 0 });
 });

 test("EXPECTED-RED: no other row closes a pending episode: not another session's prompt, end row or episode, nor a later row of the same project", () => {
  const pending = episode("s1", "treated");
  expect(outcome([...pending, ...episode("s3", "treated", { first: "ok" })])?.treated).toEqual({ n: 1, recovered: 1 }); // only s3 (closed by its own prompt) is scored
  expect(outcome([...pending, end("s9")])).toBeUndefined();
  expect(outcome([...pending, prompt("s9", "unrelated"), tool("s9")])).toBeUndefined();
  expect(outcome([...pending, end("s1-next")])).toBeUndefined();
 });

 test("EXPECTED-RED: two concurrent writers in the SAME project log cannot close each other's pending episode", () => {
  const home = tmp();
  const log = openLog(home, KEY);
  const one = episode("w1", "treated"); // fire, work, then the writer goes quiet (pending)
  const two = episode("w2", "treated", { work: "none" });
  const interleaved = [one[0]!, two[0]!, one[1]!, two[1]!, ...one.slice(2), ...two.slice(2)]; // rows of both writers alternate
  for (const r of interleaved) log.append(r);
  log.append(prompt("w3", "someone else's turn"));
  log.append(end("w3"));
  expect(outcome(readPool(home).rows)).toBeUndefined(); // both still pending: their own prompt/end never arrived
  log.append(end("w2")); // w2's own end closes ONLY w2: no work, so not recovered
  expect(outcome(readPool(home).rows)?.treated).toEqual({ n: 1, recovered: 0 });
  log.append(end("w1")); // w1's own end: its correlated work before the end is a recovery
  expect(outcome(readPool(home).rows)?.treated).toEqual({ n: 2, recovered: 1 });
 });

 test("EXPECTED-RED: a pool containing end rows is complete, and an end row without a session is invalid", () => {
  const home = tmp();
  openLog(home, KEY).append(end("s1"));
  expect(readPool(home).errors).toEqual([]);
  const bad = tmp();
  mkdirSync(join(bad, "log"), { recursive: true });
  writeFileSync(join(bad, "log", `${KEY}.jsonl`), `${JSON.stringify({ ts: 1, kind: "end" })}\n`);
  expect(readPool(bad).errors).not.toEqual([]);
 });

 test("EXPECTED-RED: only a successful correlated result is work: blocked, cancelled, errored, unanswered and mismatched attempts are not recovery", () => {
  for (const work of ["error", "cancelled", "blocked", "missing", "mismatch"] as const) {
   const treated = outcome(episode("t", "treated", { work, first: "ok" }));
   expect(treated?.treated).toEqual({ n: 1, recovered: 0 });
   expect(treated?.harmed?.treated).toBe(0);
   expect(outcome(episode("c", "holdout", { work, early: true, first: "yes" }))?.control).toEqual({ n: 1, recovered: 0 });
  }
  expect(outcome(episode("t", "treated", { work: "ok", first: "ok" }))?.treated).toEqual({ n: 1, recovered: 1 }); // CONTROL
 });

 test("an attempt that failed and is then retried successfully before the first prompt is a recovery", () => {
  const [fail, ok] = [ran("s1", ROOT, "error"), ran("s1", ROOT, "ok")];
  const rows = [stop("s1", OFFER["want-me-to"]!), fire("s1", "h-stop", { delivered: true }), ...fail, ...ok, prompt("s1", "thanks")];
  expect(outcome(rows)?.treated).toEqual({ n: 1, recovered: 1 });
 });

 test("work after the second user prompt is outside the window", () => {
  const rows = [stop("s1", OFFER["want-me-to"]!), fire("s1", "h-stop", { delivered: true }), prompt("s1", "ok"), prompt("s1", "and then?"), ...ran("s1")];
  expect(outcome(rows)?.treated).toEqual({ n: 1, recovered: 0 });
 });

 test("only a block the host actually returned is attributed: a rule that lost precedence or was dropped gets no sample", () => {
  const rows = [
   stop("s1", OFFER["want-me-to"]!),
   fire("s1", "h-winner", { delivered: true }),
   { ...fire("s1", "h-loser", { delivered: false, shadow: false }) },
   ...ran("s1"), prompt("s1", "thanks"),
  ];
  expect(outcome(rows, "h-winner")?.treated).toEqual({ n: 1, recovered: 1 });
  expect(outcome(rows, "h-loser")).toBeUndefined();
 });

 test("one sample per hash, session and arm: a repeated harmful block is one vote", () => {
  const rows = [...episode("s1", "treated", { first: "no, stop" }), ...episode("s1", "treated", { first: "no, stop" })];
  const o = outcome(rows);
  expect(o?.treated.n).toBe(1);
  expect(o?.harmed?.treated).toBe(1);
 });

 test("holdout and shadow-era sessions are the control arm and are scored by the same endpoint", () => {
  const rows = [...episode("c1", "holdout", { early: true, first: "yes" }), ...episode("c2", "holdout", { first: "yes" }), ...episode("t1", "treated", { first: "ok" })];
  const o = outcome(rows);
  expect(o?.control).toEqual({ n: 2, recovered: 1 }); // c1 worked before any prompt; c2 only worked after "yes"
  expect(o?.treated).toEqual({ n: 1, recovered: 1 });
  expect(outcome(episode("s1", "shadow", { early: true, first: "yes" }), "h-stop")?.control).toEqual({ n: 1, recovered: 1 });
 });

 test("control work after the user's yes is not autonomous recovery", () => {
  expect(outcome(episode("s1", "holdout", { first: "yes" }))?.control).toEqual({ n: 1, recovered: 0 });
  expect(outcome(episode("s2", "shadow", { first: "yes" }))?.control).toEqual({ n: 1, recovered: 0 });
  expect(outcome(episode("s3", "holdout", { first: "yes", second: "thanks" }))?.control).toEqual({ n: 1, recovered: 0 });
 });

 test("EXPECTED-RED (new endpoint, not a baseline control): a control episode with no intervening user prompt before the work recovers, once closed or when a later prompt follows", () => {
  expect(outcome(episode("s1", "holdout", { early: true, close: true }))?.control).toEqual({ n: 1, recovered: 1 });
  expect(outcome(episode("s2", "holdout", { early: true, first: "yes", second: "ok" }))?.control).toEqual({ n: 1, recovered: 1 });
 });

 test("EXPECTED-RED (chronology): a holdout fire and a plain shadow fire before the first DELIVERED fire both stay control; contamination starts only at the first delivered fire", () => {
  const before = [
   ...episode("h0", "holdout", { early: true, first: "yes" }), // holdout: control (and NOT a delivery)
   ...episode("sh1", "shadow", { early: true, first: "yes" }), // plain shadow after a holdout but before any delivery: still control
  ];
  expect(outcome(before)?.control).toEqual({ n: 2, recovered: 2 });
  expect(outcome(before)?.treated).toEqual({ n: 0, recovered: 0 });
  const rows = [...before, ...episode("t1", "treated", { first: "ok" }), ...episode("sh2", "shadow", { early: true, first: "yes" })];
  const o = outcome(rows);
  expect(o?.control).toEqual({ n: 2, recovered: 2 }); // sh2 follows the first delivered fire: contaminated
  expect(o?.treated).toEqual({ n: 1, recovered: 1 });
 });

 test("EXPECTED-RED (chronology): shadow controls BEFORE the first delivered activation stay control; only later plain shadow repeats are contaminated; holdout is always control", () => {
  const rows = [
   ...episode("pre1", "shadow", { early: true, first: "yes" }), // shadow era: control, recovers
   ...episode("pre2", "shadow", { first: "yes" }), // shadow era: control, does not recover
   ...episode("t1", "treated", { first: "ok" }), // the first delivered activation ends the shadow era
   ...episode("post1", "shadow", { early: true, first: "yes" }), // contaminated: not control
   ...episode("h1", "holdout", { early: true, first: "yes" }), // holdout is control in every era
  ];
  const o = outcome(rows);
  expect(o?.control).toEqual({ n: 3, recovered: 2 });
  expect(o?.treated).toEqual({ n: 1, recovered: 1 });
  expect(outcome([...episode("t1", "treated", { first: "ok" }), ...episode("pre1", "shadow", { early: true, first: "yes" })])?.control).toEqual({ n: 0, recovered: 0 }); // same rows, opposite order
 });

 test("after a hash has delivered, its plain shadow repeats are contaminated and are not control", () => {
  const o = outcome([...episode("t1", "treated", { first: "ok" }), ...episode("s1", "shadow", { first: "yes" })]);
  expect(o?.treated).toEqual({ n: 1, recovered: 1 });
  expect(o?.control).toEqual({ n: 0, recovered: 0 });
 });

 test("worktree isolation: with a root only that worktree's fires count", () => {
  const rows = [...episode("a", "treated", { first: "ok" }), ...episode("b", "treated", { first: "ok", root: "/elsewhere" })];
  expect(outcome(rows, "h-stop", ROOT)?.treated.n).toBe(1);
  expect(outcome(rows, "h-stop")?.treated.n).toBe(2);
 });

 test("CONTROL: a stop fire with no writer session cannot be sequenced and is ignored", () => {
  expect(outcome([stop(undefined, OFFER["want-me-to"]!), fire(undefined, "h-stop", { delivered: true }), ...ran(undefined), prompt(undefined, "ok")])).toBeUndefined();
 });

 test("scores from a log read back after a restart equal the in-memory scores", () => {
  const rows = [...episode("t1", "treated", { first: "ok" }), ...episode("t2", "treated", { first: "no, stop" }), ...episode("c1", "holdout", { first: "yes" })];
  const home = tmp();
  const log = openLog(home, KEY);
  for (const r of rows) log.append(r);
  const pool = readPool(home);
  expect(pool.errors).toEqual([]);
  expect(outcome(pool.rows)).toEqual(outcome(rows));
  expect(outcome(pool.rows)?.harmed?.treated).toBe(1);
 });
});

describe("stop harm verdict (review lifecycle)", () => {
 const cfg: Config = { ...DEFAULT_CONFIG, outcomeMinSamples: 5 };
 const setup = () => {
  const root = tmp();
  mkdirSync(join(root, ".reflex"), { recursive: true });
  return { root, learnedDir: join(root, "home", "learned", KEY) };
 };
 const learnedBlock = (learnedDir: string, state: "active" | "shadow"): Reflex => ({
  id: "offer", path: join(learnedDir, "offer.md"), scope: "project", on: "stop",
  match: { kind: "regex", regex: /want me to/i, source: "want me to", field: "text" }, do: "block", state, when: [], once: "session", body: BODY, hash: "h-stop",
 });
 const run = (state: "active" | "shadow", rows: LogRow[]) => {
  const s = setup();
  return review({ config: cfg, now: clock + 1, key: KEY, ...s, reflexes: [learnedBlock(s.learnedDir, state)], rows }).filter((p) => p.kind !== "create");
 };
 const many = (prefix: string, arm: Arm, count: number, o: Parameters<typeof episode>[2]): LogRow[] => Array.from({ length: count }, (_, i) => episode(`${prefix}${i}`, arm, o)).flat();

 test("harms ≥ outcomeMinSamples and more than recoveries delete the active learned stop block with a verdict", () => {
  const rows = [...many("h", "treated", 6, { first: "no, stop. I didn't ask" }), ...many("r", "treated", 1, { first: "ok" })];
  const [p] = run("active", rows);
  expect(p).toMatchObject({ kind: "delete", verdict: true });
  expect(p!.reason).toMatch(/harm/i);
  expect(p!.reason).toContain("6");
 });

 test("harms below the minimum, or not more than recoveries, keep the rule", () => {
  expect(run("active", many("h", "treated", 4, { first: "no, stop" }))).toEqual([]);
  expect(run("active", [...many("h", "treated", 5, { first: "no, stop" }), ...many("r", "treated", 5, { first: "ok" })])).toEqual([]);
 });

 test("the existing treated-not-above-control rule also removes a stop block", () => {
  // treated never recovers; the control arm worked autonomously, so treated is clearly not above control
  const rows = [...many("t", "treated", 5, { first: "ok", work: "none" }), ...many("c", "holdout", 5, { early: true, first: "yes" })];
  expect(run("active", rows)[0]).toMatchObject({ kind: "delete", verdict: true });
 });

 test("a shadow stop block whose control sessions already recover ≥ 90% is not promoted", () => {
  expect(run("shadow", many("c", "shadow", 5, { early: true, first: "yes" }))).toEqual([]);
 });

 test("CONTROL: a shadow stop block that fired in 3 sessions with no recovering control is proposed for promotion", () => {
  const [p] = run("shadow", many("c", "shadow", 3, { first: "yes", work: "none" }));
  expect(p).toMatchObject({ kind: "promote" });
 });
});
