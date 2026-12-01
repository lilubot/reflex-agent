// The miner proper: correction/stuck/fix/delta/start-up candidates and shift-left (move-only split of learn.ts; behavior unchanged).
import type { LogRow, Reflex } from "../../types";
import { commandDeltaCandidates, observeCommandDelta, type CommandDeltaStat } from "../cmddelta.ts";
import { ADMIT_SESSIONS, DELTA_RECOVERY_SHARE, FIXED_BY, RETRY_FUTILE_SHARE, admit, prevention, procedureCandidates, type DeltaStat, type Group, type Rejection } from "./admission.ts";
import { CD_TOLERANT, cleanCommand, compileSessionBound, isSessionBound } from "./command.ts";
import { argDelta, callKey, deltaBody, findFix, findPathFix, findRecoveryFix, instruction, recoverySteps, ritualSteps, rooted, semanticRows } from "./semantic.ts";
import { errorPattern, errorSignature, escapeRegex, failureEvidence } from "./signature.ts";
import type { Candidate } from "./types.ts";

export const CORRECTION = /^(no[,.! ]|don't|do not|never|stop|always|use .* instead|instead)/i;

const STUCK_AFTER = 3;
const SHIFT_LEFT_SESSIONS = 3;

export function mine(rows: LogRow[], existing: Reflex[], why?: (r: Rejection) => void, sessionBoundPatterns?: readonly string[]): Candidate[] {
 const sessionBound = compileSessionBound(sessionBoundPatterns);
 const out: Candidate[] = [];
 const sm = semanticRows(rows);

 // invocation by identity — never "the last tool row seen"
 const callOf = new Map<string, Extract<LogRow, { kind: "tool" }>>();
 const outcomeOf = new Map<string, boolean>(); // callKey → errored
 for (const { row } of sm) {
  if (row.kind === "tool" && row.call !== undefined) callOf.set(callKey(row), row);
  if (row.kind === "result" && row.call !== undefined) outcomeOf.set(callKey(row), row.error);
 }
 const groups = new Map<string, Group>();
 const streaks = new Map<string, { sig: string; n: number; rootless: boolean }>(); // segment+tool+subject → identical-failure streak
 for (let i = 0; i < sm.length; i++) {
  const { row, segment } = sm[i]!;
  if (row.kind === "result") {
   // an error's failed call comes from invocation identity or not at all —
   // legacy rows without `call` are never positionally attributed
   if (row.call === undefined) continue;
   const call = callOf.get(callKey(row));
   if (call === undefined) continue;
   const subject = call.command !== undefined ? cleanCommand(call.command) : (call.path ?? "");
   const streakKey = `${segment}\u0000${row.tool}\u0000${subject}`;
   if (!row.error) {
    // an identical retry that succeeded: the failure was transient, not a dead end
    const prev = streaks.get(streakKey);
    if (prev) {
     const pg = groups.get(`${row.tool}\u0000${prev.sig}`);
     if (pg) pg.retries.recovered++;
    }
    streaks.delete(streakKey);
    continue;
   }
   if (!failureEvidence(row.text)) continue;
   const sig = errorSignature(row.text);
   if (sig === undefined) continue; // git chatter with no error:/fatal: diagnostic: no candidate (issue #35)
   const key = `${row.tool}\u0000${sig}`;
   const g = groups.get(key) ?? { tool: row.tool, sig, count: 0, rootedCount: 0, failCmds: new Set<string>(), demonstrated: new Set<string>(), retries: { futileIn: new Set<string>(), futile: 0, recovered: 0 }, text: row.text, firstTs: row.ts, deltaObs: 0, deltas: new Map<string, DeltaStat>(), cmdDeltaObs: 0, cmdDeltas: new Map<string, CommandDeltaStat>(), recs: new Map<string, { steps: string[]; rootless: boolean }>() };   // parallel rooted count: rootless rows still count toward emission, but never toward
   // a candidate's rooted threshold — retained rootless history must neither taint nor
   // inflate a later rooted recovery
   if (rooted(row)) g.rootedCount++;
   groups.set(key, g);
   g.count++;
   const streak = streaks.get(streakKey);
   const same = streak?.sig === sig;
   const n = same ? streak.n + 1 : 1;
   if (same) {
    g.retries.futile++;
    g.retries.futileIn.add(segment);
   }
   const streakRootless = (same && streak.rootless) || !rooted(row) || !rooted(call);
   streaks.set(streakKey, { sig, n, rootless: streakRootless });
   if (n >= STUCK_AFTER && subject && !isSessionBound(subject, sessionBound)) g.stuck ??= { text: row.text, ts: row.ts, rootless: streakRootless };
   const d = call.args === undefined ? undefined : argDelta(sm, i, row.tool, call.args);
   if (call.command !== undefined) observeCommandDelta(g, sm, i, row.tool, call, d, sessionBound);
   if (d) {
    g.deltaObs++;
    if (d.added.length + d.removed.length > 0) {
     const dk = JSON.stringify([d.added, d.removed]);
     const e = g.deltas.get(dk) ?? { added: d.added, removed: d.removed, sessions: new Set<string>(), n: 0, ts: 0, rootless: false };
     e.sessions.add(segment);
     e.n++;
     e.ts = Math.max(e.ts, row.ts);
     e.rootless ||= d.rootless || !rooted(row) || !rooted(call);
     g.deltas.set(dk, e);
    }
   }
   if (call.command !== undefined) {
    g.failCmds.add(call.command);
    // #59 procedures: every occurrence records its session's proven recovery, whatever the
    // count — ≥2 sessions agreeing on the same ordered steps is real evidence
    const rec = recoverySteps(sm, i, row.tool, g.failCmds, sig, sessionBound);
    if (rec) g.recs.set(segment, { steps: rec.steps, rootless: rec.rootless || !rooted(row) || !rooted(call) });
    // issue #43: every occurrence runs the recovery scan — a single-candidate recovery
    // demonstrates its remedy for the whole signature group, so a later recovery that only
    // proves a command SEQUENCE cannot credit its last command over an earlier demonstrated one
    const recovery = findRecoveryFix(sm, i, row.tool, g.failCmds, g.demonstrated, sessionBound);
    if (recovery?.proven !== undefined) g.demonstrated.add(recovery.proven);
    if (g.count < 2) continue;
    const fix = findFix(sm, i, row.tool, g.failCmds, sessionBound) ?? recovery?.fix;
    if (fix === undefined) continue;
    // rooted is per candidate: the ≥2 threshold must be met by rooted failures ALONE
    // and the fix itself rooted — otherwise the remedy stays lane-less in learn()
    const rootless = g.rootedCount < 2 || fix.rootless;
    out.push({
     on: "result",
     field: "text",
     source: errorPattern(row.text)!, // defined: this text passed signature admission above
     body: `${FIXED_BY}${fix.command}`,
     tool: row.tool,
     ts: row.ts,
     sig,
     rootless,
     segment,
    });
   } else if (call.path !== undefined && g.count >= 2) {
    const via = findPathFix(sm, i, row.tool, call.path);
    if (via === undefined) continue;
    out.push({
     on: "result",
     field: "text",
     source: errorPattern(row.text)!, // defined: this text passed signature admission above
     body: `Last time this ${row.tool} error was resolved by running ${via.tool} on the same file first, then retrying the ${row.tool}.`,
     tool: row.tool,
     ts: row.ts,
     sig,
     rootless: g.rootedCount < 2 || via.rootless,
     segment,
    });
   }
   continue;
  }
  if (row.kind === "prompt") {
   // correction: look back at most 2 SEMANTIC rows OF THIS session segment for the tool row
   // this corrects — foreign-session rows neither pair nor consume a look-back slot (F4)
   let seen = 0;
   for (let k = i - 1; k >= 0 && seen < 2; k--) {
    const prev = sm[k]!;
    if (prev.segment !== segment) continue;
    seen++;
    if (prev.row.kind !== "tool" || !prev.row.command) continue;
    const first = cleanCommand(prev.row.command).split(/\s+/)[0] ?? "";
    const said = CORRECTION.test(row.text) ? instruction(row.text) : undefined;
    if (first && said && !isSessionBound(prev.row.command, sessionBound)) {
     out.push({
      on: "tool",
      field: "command",
      source: `${CD_TOLERANT}${escapeRegex(first)}\\b`,
      body: `Earlier correction after \`${first}\`: ${said}`,
      tool: prev.row.tool,
      ts: row.ts,
      sig: first,
      rootless: !rooted(row) || !rooted(prev.row),
      segment,
     });
    }
   }
  }
 }
 // §10.1 argument deltas: minted per (group, delta) once the whole log is scanned — the
 // gates need every recovery instance, not the prefix a single failure sees
 for (const g of groups.values()) {
  for (const d of g.deltas.values()) {
   const body = deltaBody(d.added, d.removed);
   if (d.sessions.size < ADMIT_SESSIONS || d.n < DELTA_RECOVERY_SHARE * g.deltaObs) {
    why?.({ gate: "delta", source: errorPattern(g.text)!, body, detail: `same argument delta in ${d.sessions.size} sessions, ${d.n} of ${g.deltaObs} observable recoveries` });
    continue;
   }
   out.push({
    on: "result",
    field: "text",
    source: errorPattern(g.text)!,
    body,
    tool: g.tool,
    ts: d.ts,
    sig: g.sig,
    rootless: g.rootedCount < 2 || d.rootless,
    evidence: `argument delta in ${d.sessions.size} sessions, ${d.n} of ${g.deltaObs} observable recoveries`,
   });
  }
  // §10.1 command-token deltas (#74): same gates, over command-observable recoveries
  out.push(...commandDeltaCandidates(g, why));
 }
 // §10.1 procedures (#59): minted per group once the whole log is scanned, and minted
 // BEFORE admission so a chain replaces the single-step remedy of its group instead of
 // rivaling it at the remedy gate (two bodies on one matcher name nothing)
 for (const g of groups.values()) {
  const failing = [...new Set([...g.failCmds].map(cleanCommand))];
  procedureCandidates(g, out, g.recs.size > 0 && failing.length === 1 ? ritualSteps(sm, g.tool, failing[0]!, new Set(g.recs.keys()), sessionBound) : new Map(), sessionBound);
 }
 const admitted = admit(out, sm, why);
 // the stuck hint is moot only when the group's fix was ADMITTED: a remedy rejected at
 // admission (single-session evidence) must not swallow the hint other sessions earned (#47)
 const fixedGroups = new Set<string>();
 for (const c of admitted) {
  if (c.on !== "result") continue;
  // chains carry no single session (their evidence is the ≥2-session agreement itself);
  // deltas and stuck hints stay group-level without marking their group fixed
  if (c.segment === undefined && !c.body.startsWith(FIXED_BY)) continue;
  const key = `${c.tool}\u0000${c.sig}`;
  fixedGroups.add(key);
  // A full procedure is not one runnable prevention alternative; a demonstrated first
  // line still is, even when the result hint also names the complete procedure.
  const first = c.body.split("\n", 1)[0]!;
  if (first.startsWith(FIXED_BY) && !first.includes(", then ")) {
   const g = groups.get(key);
   if (g) g.fix ??= { cmd: first.slice(FIXED_BY.length), ts: c.ts, rootless: c.rootless };
  }
 }
 const stuck: Candidate[] = [];
 for (const g of groups.values()) {
  if (!g.stuck || fixedGroups.has(`${g.tool}\u0000${g.sig}`)) continue;
  // "do not retry it unchanged" is only true where unchanged retries keep failing: a transient
  // error (an aborted request, a flaky service) that a plain retry fixes must not teach it
  const { futileIn, futile, recovered } = g.retries;
  if (futileIn.size < ADMIT_SESSIONS || futile < RETRY_FUTILE_SHARE * (futile + recovered)) {
   why?.({ gate: "futility", source: errorPattern(g.stuck.text)!, body: "stuck", detail: `identical retries failed again ${futile}x in ${futileIn.size} sessions, succeeded ${recovered}x` });
   continue;
  }
  stuck.push({
   on: "result",
   field: "text",
   source: errorPattern(g.stuck.text)!, // stuck text was admitted before grouping
   body: `This exact failure repeated ${STUCK_AFTER}+ times in one earlier session and rerunning the same call never fixed it. Do not retry it unchanged: read the error, then change the command or approach.`,
   tool: g.tool,
   ts: g.stuck.ts,
   sig: g.sig,
   rootless: g.stuck.rootless,
  });
 }
 admitted.push(...admit(stuck, sm, why));
 const calls = new Map<string, { cmd: string; error: boolean | undefined }[]>(); // tool → its correlated calls
 for (const [key, row] of callOf) {
  const list = calls.get(row.tool) ?? [];
  list.push({ cmd: row.command ?? "", error: outcomeOf.get(key) });
  calls.set(row.tool, list);
 }
 for (const g of groups.values()) {
  const p = prevention(g, calls.get(g.tool) ?? []);
  if (p) admitted.push(p);
 }
 admitted.push(...shiftLeft(rows, existing));
 return admitted;
}

/**
 * Stop guards that keep blocking are requirements the agent learns too late: surface them at the
 * first prompt. Only current project/user guards qualify — a pack guard is gated per project and
 * per session by its owner, and copying its text into a learned file would route around that gate.
 */
function shiftLeft(rows: LogRow[], existing: Reflex[]): Candidate[] {
 // A learned unneeded-stop block is conditional (it blocks only an offer-shaped stop), so shift-left must not
 // turn it into an unconditional first-prompt inject (#180). Hand-written stop guards keep shift-left.
 const owned = new Set(existing.filter((r) => r.scope !== "pack" && r.on === "stop" && r.do === "block" && !r.learned).map((r) => r.hash));
 const guards = new Map<string, { sessions: Set<string>; snippet: string; reflex: string; ts: number; rootless: boolean }>();
 for (const r of rows) {
  if (r.kind !== "fired" || r.event !== "stop" || r.action !== "block" || r.shadow || !r.delivered || !owned.has(r.hash)) continue;
  const g = guards.get(r.hash) ?? { sessions: new Set<string>(), snippet: r.snippet, reflex: r.reflex, ts: r.ts, rootless: false };
  g.sessions.add(r.session ?? `legacy:${r.ts}`);
  g.ts = Math.max(g.ts, r.ts);
  if (!rooted(r)) g.rootless = true;
  guards.set(r.hash, g);
 }
 const out: Candidate[] = [];
 for (const g of guards.values()) {
  const line = (g.snippet.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim().slice(0, 200);
  if (g.sessions.size < SHIFT_LEFT_SESSIONS || !line) continue;
  out.push({
   on: "prompt",
   field: "text",
   source: "\\S",
   body: `Before you finish, a stop check (${g.reflex}) will require: ${line}`,
   tool: "stop",
   ts: g.ts,
   sig: g.reflex,
   rootless: g.rootless,
  });
 }
 return out;
}
