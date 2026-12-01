import { evaluate } from "../core/evaluate.ts";
import { DEFAULT_CONFIG, type LogRow, type Reflex } from "../types.ts";
import type { HistorySession } from "./harvest.ts";
import { cleanCommand, tokens } from "./learn.ts";

// Offline replay judge, shared by harvest and harness seed admission.
/** How a fire would have played out, judged only from what the agent did next in that session. */
type Verdict = "helpful" | "wrong" | "neutral";
type Kind = "fix" | "pathfix" | "stuck" | "prevention" | "correction" | "delta" | "other";
interface Tally {
 fires: number;
 helpful: number;
 wrong: number;
 neutral: number;
 /** failed calls a followed hint would have avoided */
 saved: number;
 /** injected characters: the hint's context cost */
 chars: number;
}
const tally = (): Tally => ({ fires: 0, helpful: 0, wrong: 0, neutral: 0, saved: 0, chars: 0 });
const add = (t: Tally, v: Verdict, saved: number, chars: number) => {
 t.fires++;
 t[v]++;
 t.saved += saved;
 t.chars += chars;
};
const kindOf = (body: string): Kind =>
 body.startsWith("Last time this error was fixed by:")
  ? "fix"
  : body.startsWith("This error was resolved by")
   ? "delta"
   : body.includes("resolved by running")
    ? "pathfix"
    : body.includes("Do not retry it unchanged")
     ? "stuck"
     : body.includes("What worked instead")
      ? "prevention"
      : body.startsWith("Earlier correction")
       ? "correction"
       : "other";
/** The delta a hint body names, parsed back from the miner's own `deltaBody` contract (learn.ts). */
const deltaOf = (body: string): { added: string[]; removed: string[] } | undefined => {
 const m = /^This error was resolved by (?:adding ((?:`[^`]+`(?:, )?)+))?(?: and )?(?:removing ((?:`[^`]+`(?:, )?)+))?\./.exec(body);
 if (!m) return undefined;
 const keys = (g: string | undefined) => [...(g ?? "").matchAll(/`([^`]+)`/g)].map((x) => x[1]!);
 return { added: keys(m[1]), removed: keys(m[2]) };
};
const LOOKAHEAD = 20;

/** IDF keeps ubiquitous command tokens from counting as remedy adoption. */
export function idfWeight(sessions: HistorySession[]): (token: string) => number {
 const df = new Map<string, number>();
 let docs = 0;
 for (const s of sessions)
  for (const r of s.rows) {
   if (r.kind !== "tool" || !r.command) continue;
   docs++;
   for (const t of new Set(tokens(cleanCommand(r.command)))) df.set(t, (df.get(t) ?? 0) + 1);
  }
 return (t: string) => Math.log((docs + 1) / ((df.get(t) ?? 0) + 1));
}

// Replay uses the #56 argument-key verdict, narrowed by #64 to provably identical commands.
/** Replay held-out sessions as the runtime fires `rules`, reporting each judged fire and each error result. */
function replay(
 sessions: HistorySession[],
 rules: Reflex[],
 distilledRules: ReadonlySet<Reflex>,
 weight: (token: string) => number,
 on: { fire: (rule: Reflex, v: Verdict, saved: number) => void; error: (covered: boolean) => void },
): void {
 const resultRules = rules.filter((r) => r.on === "result");
 const toolRules = rules.filter((r) => r.on === "tool");
 for (const s of sessions) {
  const rows = s.rows;
  const resultOf = new Map<string, Extract<LogRow, { kind: "result" }>>();
  for (const r of rows) if (r.kind === "result" && r.call) resultOf.set(r.call, r);
  const callOf = new Map<string, Extract<LogRow, { kind: "tool" }>>();
  for (const r of rows) if (r.kind === "tool" && r.call) callOf.set(r.call, r);
  const spent = new Set<Reflex>();
  const subject = (t: Extract<LogRow, { kind: "tool" }>) => (t.command !== undefined ? cleanCommand(t.command) : (t.path ?? ""));
  /** later same-tool calls with their outcome, within the lookahead */
  const later = (from: number, tool: string) => {
   const out: { row: Extract<LogRow, { kind: "tool" }>; error: boolean | undefined }[] = [];
   for (let k = from + 1; k < rows.length && out.length < LOOKAHEAD; k++) {
    const r = rows[k]!;
    if (r.kind === "tool" && r.tool === tool) out.push({ row: r, error: r.call ? resultOf.get(r.call)?.error : undefined });
   }
   return out;
  };
  const fire = (rule: Reflex, v: Verdict, saved: number) => {
   spent.add(rule);
   on.fire(rule, v, saved);
  };
  for (let i = 0; i < rows.length; i++) {
   const row = rows[i]!;
   if (row.kind === "tool") {
    const fired = evaluate(toolRules, { event: "tool", fields: { tool: row.tool, command: row.command, path: row.path } }, DEFAULT_CONFIG).fired;
    for (const f of fired) {
     if (spent.has(f.reflex)) continue;
     const outcome = row.call ? resultOf.get(row.call)?.error : undefined;
     const judged = (kindOf(f.reflex.body) === "prevention" || distilledRules.has(f.reflex)) && outcome !== undefined;
     fire(f.reflex, !judged ? "neutral" : outcome ? "helpful" : "wrong", judged && outcome ? 1 : 0);
    }
    continue;
   }
   if (row.kind !== "result" || !row.error) continue;
   const fired = evaluate(resultRules, { event: "result", fields: { tool: row.tool, text: row.text, error: "1" } }, DEFAULT_CONFIG).fired;
   on.error(fired.length > 0);
   const call = row.call ? callOf.get(row.call) : undefined;
   for (const f of fired) {
    if (spent.has(f.reflex)) continue;
    const kind = kindOf(f.reflex.body);
    const next = later(i, row.tool);
    if (kind === "fix") {
     const remedy = f.reflex.body.slice("Last time this error was fixed by:".length).split("\n", 1)[0]!.trim();
     // A chain is adopted only when every exact command succeeds in the suggested order.
     if (/^`[^`]+`(?:, then `[^`]+`)+$/.test(remedy)) {
      const stages = remedy.slice(1, -1).split("`, then `").map(cleanCommand);
      let stage = 0;
      let failed = 0;
      let v: Verdict = "neutral";
      for (const n of next) {
       const index = stages.indexOf(cleanCommand(n.row.command ?? ""));
       if (index !== -1) {
        if (n.error) { v = "wrong"; break; }
        if (index < stage && n.error === false) continue;
        if (index !== stage || n.error !== false) break;
        stage++;
        if (stage === stages.length) { v = "helpful"; break; }
       } else if (n.error) failed++;
      }
      fire(f.reflex, v, v === "helpful" ? failed : 0);
      continue;
     }
     const want = new Set(tokens(cleanCommand(remedy)));
     const wantW = [...want].reduce((a, t) => a + weight(t), 0);
     let failed = 0;
     let v: Verdict = "neutral";
     for (const n of next) {
      const got = new Set(tokens(cleanCommand(n.row.command ?? "")));
      const both = [...want].filter((t) => got.has(t)).reduce((a, t) => a + weight(t), 0);
      if (wantW > 0 && both / wantW >= 0.5) {
       v = n.error === false ? "helpful" : "wrong";
       break;
      }
      if (n.error) failed++;
     }
     fire(f.reflex, v, v === "helpful" ? failed : 0);
    } else if (kind === "stuck" && call) {
     const same = next.filter((n) => subject(n.row) === subject(call));
     let futile = 0;
     for (const n of same) {
      if (n.error === false) break;
      if (n.error) futile++;
     }
     const v: Verdict = same.length === 0 ? "neutral" : futile > 0 ? "helpful" : "wrong";
     fire(f.reflex, v, futile);
    } else if (kind === "delta") {
     const d = deltaOf(f.reflex.body);
     const nextOne = next[0];
     // #74 command-token delta: every named unit is flag-shaped (leading "-"). Applied
     // means the NEXT same-tool call's cleaned command runs the SAME program with every
     // added unit present as a unit and every removed one absent — a change from the failing call
     const units = d === undefined ? [] : [...d.added, ...d.removed];
     if (units.length > 0 && units.every((u) => u.startsWith("-"))) {
      const failTok = call?.command !== undefined ? cleanCommand(call.command).split(/\s+/) : undefined;
      const nextTok = nextOne?.row.command !== undefined ? cleanCommand(nextOne.row.command).split(/\s+/) : undefined;
      /** a unit runs only as the learner emits it: the flag immediately followed by its
       * value (`--env test`) or the "=" spelling (`--env=test`) — a lone value token
       * elsewhere in the command (`--env prod --label test`) never adopts the unit.
       * Removal is judged by the same rule, mirrored: a removed unit counts as gone
       * only when the unit itself no longer runs, whichever spelling it used (#87). */
      const unitPresent = (tok: string[], unit: string): boolean => {
       const sp = unit.indexOf(" ");
       let name = sp === -1 ? unit : unit.slice(0, sp);
       let value = sp === -1 ? undefined : unit.slice(sp + 1);
       const eq = name.indexOf("=");
       if (sp === -1 && eq !== -1) { value = name.slice(eq + 1); name = name.slice(0, eq); }
       return value === undefined ? tok.includes(name) : tok.some((t, j) => (t === name && tok[j + 1] === value) || t === `${name}=${value}`);
      };
      const applied =
       failTok !== undefined &&
       nextTok !== undefined &&
       failTok[0] === nextTok[0] &&
       d!.added.every((u) => unitPresent(nextTok, u)) &&
       d!.removed.every((u) => !unitPresent(nextTok, u)) &&
       !(d!.added.every((u) => unitPresent(failTok, u)) && d!.removed.every((u) => !unitPresent(failTok, u)));
      fire(f.reflex, !applied || nextOne?.error === undefined ? "neutral" : nextOne.error ? "wrong" : "helpful", applied && nextOne?.error === false ? 1 : 0);
      continue;
     }
     // key-delta (#56): applied: the NEXT same-tool call carries every added key and none
     // of the removed ones, and that shape is a change from the failing call (not the shape it already had)
     const applied =
      d !== undefined &&
      nextOne !== undefined &&
      nextOne.row.args !== undefined &&
      call?.args !== undefined &&
      d.added.every((k) => nextOne.row.args!.includes(k)) &&
      d.removed.every((k) => !nextOne.row.args!.includes(k)) &&
      !(d.added.every((k) => call.args!.includes(k)) && d.removed.every((k) => !call.args!.includes(k)));
     fire(f.reflex, !applied || nextOne.error === undefined ? "neutral" : nextOne.error ? "wrong" : "helpful", applied && nextOne.error === false ? 1 : 0);
    } else if (distilledRules.has(f.reflex)) {
     // an unchanged retry that PASSES means the error was transient: the advice addressed nothing.
     // Unchanged needs the same cleaned command AND identical `args` key sets (#64): keys alone
     // match any later call of the tool, and a path tool's body is not logged, so a corrected
     // re-edit of the same file is not provably unchanged
     const nextOne = next[0];
     const unchanged = call?.command !== undefined && nextOne?.row.command !== undefined && cleanCommand(call.command) === cleanCommand(nextOne.row.command) && call.args !== undefined && nextOne.row.args !== undefined && call.args.join("\u0000") === nextOne.row.args.join("\u0000");
     if (nextOne && nextOne.error === false && unchanged) {
      fire(f.reflex, "wrong", 0);
      continue;
     }
     // advice hint: it addresses the mistakes the session goes on to repeat (opportunity, not proof)
     let repeats = 0;
     for (let k = i + 1; k < rows.length; k++) {
      const r = rows[k]!;
      if (r.kind === "result" && r.error && f.reflex.match.kind === "regex" && f.reflex.match.regex.test(r.text)) repeats++;
     }
     fire(f.reflex, repeats > 0 ? "helpful" : "neutral", repeats);
    } else fire(f.reflex, "neutral", 0);
   }
  }
 }
}

export { replay, kindOf, deltaOf, tally, add as addTo, LOOKAHEAD };
export type { Verdict as FireVerdict, Kind as FireKind, Tally };
