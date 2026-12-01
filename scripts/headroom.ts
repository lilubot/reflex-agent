// bun scripts/headroom.ts --rules <dir> [--log <home>/log] [--match <regex>]
//
// Zero-quota gate before a paid lab run. A hit is a row evaluate() would fire the rule on
// (on: tool against the tool row, on: result against an error result, field and all).
// A repeat is a later same-tool hit. It is reachable when that retry was issued after the
// first hit's result returned, and same-batch when it was issued before. `lab` at 5
// sessions with a reachable repeat, `retire` if it never matches, otherwise `skip`.
// A log directory that is missing, unreadable, or holds no project logs is an error (exit 1):
// an empty pool would otherwise report every rule as `retire`. Rules whose event or match
// field the log cannot show (`on: prompt`, `on: stop`, tool `content`, any field outside the
// observable set) are `unscorable`, never `retire`.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resultRules } from "../src/core/evaluate.ts";
import { parseReflex } from "../src/core/parse.ts";
import { readPool } from "../src/loop/log.ts";
import { DEFAULT_CONFIG, DEFAULT_FIELD, type LogRow, type Reflex, type Signal } from "../src/types.ts";
import { JudgeCache } from "../src/core/judge.ts";
import { resolveSignal } from "../src/runtime/index.ts";
import { offlineJudgeOptions } from "./judge-options.ts";
import type { OfflineJudgeOptions } from "./judge-options.ts";

export interface HeadroomStat {
 name: string;
 sessions: number;
 repeats: number;
 reachable: number;
 sameBatch: number;
 reachableSessions: number;
 verdict: "lab" | "retire" | "skip" | "unscorable";
}

const LAB_SESSIONS = 5;

interface Hit { ts: number; i: number; tool: string; call?: string }
interface Issued { ts: number; i: number }

/** Fields headroom can actually see in a log row, per event. */
const OBSERVABLE: Record<"tool" | "result", Record<string, true>> = {
 tool: { tool: true, command: true, path: true },
 result: { tool: true, text: true, error: true },
};



/** Sessions with a runtime match, and how many same-tool retries a hint could have reached. */
export async function headroom(rows: LogRow[], rules: Reflex[], options: OfflineJudgeOptions = {}): Promise<HeadroomStat[]> {
 const toolRules = rules.filter((r) => r.on === "tool" && !unscorable(r, !!options.judge));
 const errorRules = resultRules(rules.filter((r) => r.on === "result" && !unscorable(r, !!options.judge)), "", true);
 const unknown = new Set<Reflex>();
 const observed = new Set<Reflex>();
 const cache = new JudgeCache();
 const score = async (candidates: Reflex[], signal: Signal, row: LogRow) => {
  // Tool logs retain argument names, not the text written by either host.
  const missingContent = row.kind === "tool" && row.args?.some(arg => arg === "content" || arg === "new_string" || arg === "new_source");
  const complete = candidates.filter((rule) => {
   if (rule.match.kind !== "llm") return true;
   if (missingContent) { unknown.add(rule); return false; }
   if (Object.values(signal.fields).some((value) => typeof value === "string" && value.length === 300)) { unknown.add(rule); return false; }
   if (row.truncated && Object.keys(row.truncated).some((field) => field in signal.fields)) { unknown.add(rule); return false; }
   // Tool rows never retain content. A content prefilter cannot be reconstructed.
   const field = rule.match.prefilter?.field;
   if (field && signal.fields[field] === undefined) { unknown.add(rule); return false; }
   return true;
  });
  const result = await resolveSignal(complete, signal, options.config ?? DEFAULT_CONFIG, {
   judge: options.judge, cache, writer: "session" in row ? row.session : "", generation: "headroom", offline: true,
  });
  for (const rule of complete) if (result.unscorable?.has(rule.hash)) unknown.add(rule);
  for (const rule of complete) {
   const trace = result.judges?.find((trace) => trace.hash === rule.hash);
   if (trace && ["true", "false", "prefilter"].includes(trace.status)) observed.add(rule);
   else if (rule.match.kind === "llm") unknown.add(rule);
  }
  return result.verdict.fired;
 };
 const index = new Map<Reflex, number>(rules.map((r, i) => [r, i]));
 const sessions = new Map<string, { calls: Map<string, Issued>; returned: Map<string, Issued>; hits: Hit[][] }>();
 let i = 0;
 for (const row of rows) {
  const at = i++;
  if (!("session" in row) || typeof row.session !== "string" || row.session === "") continue;
  const session = row.session;
  let bag = sessions.get(session);
  if (!bag) {
   bag = { calls: new Map(), returned: new Map(), hits: rules.map(() => []) };
   sessions.set(session, bag);
  }
  const note = (fired: { reflex: Reflex }[], tool: string, call: string | undefined): void => {
   for (const f of fired) {
    const slot = index.get(f.reflex);
    if (slot === undefined) continue;
    const hit: Hit = { ts: row.ts, i: at, tool };
    if (call !== undefined) hit.call = call;
    bag!.hits[slot]!.push(hit);
   }
  };
  if (row.kind === "tool") {
   const call = typeof row.call === "string" ? row.call : undefined;
   if (call !== undefined) {
    const prev = bag.calls.get(call);
    if (!prev || row.ts < prev.ts) bag.calls.set(call, { ts: row.ts, i: at });
   }
   if (toolRules.length === 0) continue;
   const fields: Signal["fields"] = { tool: row.tool, command: row.command, path: row.path };
   note(await score(toolRules, { event: "tool", fields }, row), row.tool, call);
  } else if (row.kind === "result" && row.error === true && errorRules.length > 0) {
   const call = typeof row.call === "string" ? row.call : undefined;
   if (call !== undefined) {
    const prev = bag.returned.get(call);
    if (!prev || row.ts < prev.ts) bag.returned.set(call, { ts: row.ts, i: at });
   }
   const fields: Signal["fields"] = { tool: row.tool, text: row.text, error: "1" };
   note(await score(errorRules, { event: "result", fields }, row), row.tool, call);
  } else if (row.kind === "result" && typeof row.call === "string") {
   const prev = bag.returned.get(row.call);
   if (!prev || row.ts < prev.ts) bag.returned.set(row.call, { ts: row.ts, i: at });
  }
 }
 const stats = rules.map((rule, p): HeadroomStat => {
  if (unscorable(rule, !!options.judge) || unknown.has(rule) || (rule.match.kind === "llm" && !observed.has(rule))) return { name: rule.id, sessions: 0, repeats: 0, reachable: 0, sameBatch: 0, reachableSessions: 0, verdict: "unscorable" };
  let sessionsN = 0;
  let repeats = 0;
  let reachable = 0;
  let sameBatch = 0;
  let reachableSessions = 0;
  for (const bag of sessions.values()) {
   const hits = bag.hits[p]!;
   if (hits.length === 0) continue;
   sessionsN++;
   hits.sort((a, b) => a.ts - b.ts || a.i - b.i);
   const anchor = hits[0]!;
   let reached = false;
   for (let h = 1; h < hits.length; h++) {
    const hit = hits[h]!;
    if (hit.tool !== anchor.tool) continue;
    repeats++;
    if (rule.on === "tool") {
     const back = anchor.call === undefined ? undefined : bag.returned.get(anchor.call);
     if (!back) continue;
     if (hit.ts > back.ts || (hit.ts === back.ts && hit.i > back.i)) {
      reachable++;
      reached = true;
     } else sameBatch++;
    } else {
     const call = hit.call === undefined ? undefined : bag.calls.get(hit.call);
     if (!call) continue;
     if (call.ts > anchor.ts || (call.ts === anchor.ts && call.i > anchor.i)) {
      reachable++;
      reached = true;
     } else sameBatch++;
    }
   }
   if (reached) reachableSessions++;
  }
  let verdict: HeadroomStat["verdict"] = "skip";
  if (sessionsN === 0) verdict = "retire";
  else if (reachableSessions >= LAB_SESSIONS) verdict = "lab";
  return { name: rule.id, sessions: sessionsN, repeats, reachable, sameBatch, reachableSessions, verdict };
 });
 stats.sort((a, b) => b.reachable - a.reachable || b.reachableSessions - a.reachableSessions || a.name.localeCompare(b.name));
 return stats;
}

export function report(stats: HeadroomStat[]): string {
 const cols = ["rule", "sessions", "repeats", "reachable", "same-batch", "reachable-sessions", "verdict"];
 const body = stats.map((s) => [s.name, s.sessions, s.repeats, s.reachable, s.sameBatch, s.reachableSessions, s.verdict]);
 const width = cols.map((c, i) => Math.max(c.length, ...body.map((r) => String(r[i]).length)));
 const line = (cells: readonly (string | number)[]): string => cells.map((c, i) => String(c).padEnd(width[i]!)).join("  ");
 const n = (v: HeadroomStat["verdict"]): number => stats.filter((s) => s.verdict === v).length;
 return [line(cols), ...body.map(line), `lab ${n("lab")}  skip ${n("skip")}  retire ${n("retire")}  unscorable ${n("unscorable")}`].join("\n");
}

export function readRules(dir: string): Reflex[] {
 let names: string[];
 try {
  names = readdirSync(dir).sort();
 } catch {
  throw new Error(`rules directory unreadable: ${dir}`);
 }
 const out: Reflex[] = [];
 for (const name of names) {
  if (!name.endsWith(".md")) continue;
  const path = join(dir, name);
  const parsed = parseReflex(readFileSync(path, "utf8"), path, "harness");
  if ("message" in parsed) throw new Error(`${name}: ${parsed.message}`);
  out.push(parsed);
 }
 if (out.length === 0) throw new Error(`no rules in ${dir}`);
 return out;
}

function matchReflex(source: string): Reflex {
 let regex: RegExp;
 try {
  regex = new RegExp(source, "i");
 } catch {
  throw new Error(`invalid --match regex /${source}/`);
 }
 return {
  id: source,
  path: "match.md",
  scope: "harness",
  on: "result",
  match: { kind: "regex", field: "text", regex, source },
  do: "inject",
  state: "shadow",
  when: [],
  once: "session",
  body: "",
  hash: "",
 };
}

/** Why headroom cannot score this rule, or undefined when it can. */
export function unscorable(rule: Reflex, hasJudge = false): string | undefined {
 if (rule.on !== "tool" && rule.on !== "result") return `on: ${rule.on} is never logged`;
 if (rule.forecast) return "forecast state is not recorded in this cohort";
 if (rule.match.kind === "llm") {
  if (!hasJudge) return "LLM matcher needs explicit captured or local judge";
  const field = rule.match.prefilter?.field;
  if (field && !OBSERVABLE[rule.on][field]) return `prefilter field ${field} is not recorded`;
  return undefined;
 }
 // An AND/OR matcher is scorable only when EVERY condition is a regex whose field is logged for the event.
 const seen = OBSERVABLE[rule.on];
 const regexFields: string[] = [];
 const collectFields = (m: typeof rule.match): string | undefined => {
  if (m.kind === "regex") {
   regexFields.push(m.field ?? DEFAULT_FIELD[rule.on]);
   return undefined;
  }
  if (m.kind === "and" || m.kind === "or") {
   for (const child of m.matchers) {
    const err = collectFields(child);
    if (err) return err;
   }
   return undefined;
  }
  return `${rule.on} rules with ${m.kind} matchers cannot be scored against headroom logs`;
 };
 const unsupported = collectFields(rule.match);
 if (unsupported) return unsupported;
 for (const field of regexFields) {
  if (!seen[field]) return `${rule.on} rules can only match ${Object.keys(seen).join(", ")}, not ${field}`;
 }
 return undefined;
}

export function loadRows(logDir: string): LogRow[] {
 try {
  if (!statSync(logDir).isDirectory()) throw new Error("not a directory");
 } catch {
  throw new Error(`log directory unreadable: ${logDir}`);
 }
 const pool = readPool(dirname(logDir), logDir);
 if (pool.errors.length) throw new Error(`incomplete log: ${pool.errors.join("; ")}`);
 if (pool.projects === 0) throw new Error(`no project logs in ${logDir}`);
 return pool.rows;
}

function opt(argv: string[], name: string): string | undefined {
 const i = argv.indexOf(name);
 if (i < 0) return undefined;
 const value = argv[i + 1];
 if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
 return value;
}


async function main(argv: string[]): Promise<void> {
 const rulesDir = opt(argv, "--rules");
 const match = opt(argv, "--match");
 if (!rulesDir && match === undefined) throw new Error("--rules or --match is required");
 const rules = rulesDir ? readRules(rulesDir) : [];
 if (match !== undefined) rules.push(matchReflex(match));
 const judge = offlineJudgeOptions(argv);
 const stats = await headroom(loadRows(resolve(opt(argv, "--log") ?? join(process.env.REFLEX_HOME || join(homedir(), ".reflex"), "log"))), rules, judge);
 if (argv.includes("--json")) console.log(JSON.stringify({ stats, ...(judge.metadata ? { judge: judge.metadata } : {}) }, null, 2));
 else console.log([report(stats), ...(judge.metadata ? [`judge ${JSON.stringify(judge.metadata)}`] : [])].join("\n"));
}

if (import.meta.main) {
 try {
  await main(process.argv.slice(2));
 } catch (e) {
  console.log(`headroom: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
 }
}
