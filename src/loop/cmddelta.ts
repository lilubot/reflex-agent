// Issue #74: command-token (flag) deltas. The #56 argument delta compares tool-call
// argument KEY names, so a flag added inside the `command` string is invisible to it,
// and fix/recovery mining names whole commands, which never transfer. A command delta
// is the failing command and the NEXT same-tool success agreeing on every retained
// token (same program, positionals, order, pipes) and differing only by a small set of
// flag tokens — a flag and its value count as one unit (`--env test`). Gates are #56's:
// the same delta in ≥2 sessions and ≥60% of the group's command-observable recoveries
// (recoveries where both calls carry a command; unchanged commands and non-flag command
// changes count against). A recovery whose argument KEYS changed is the #56 key delta's
// evidence instead — a key delta wins when both could apply — and a recovery missing
// `command` on either side is unobservable, never "no delta".
import type { LogRow } from "../types.ts";
import {
 ADMIT_SESSIONS,
 callKey,
 cleanCommand,
 DELTA_RECOVERY_SHARE,
 deltaBody,
 ENV_ASSIGN,
 errorPattern,
 RECOVERY_SPAN,
 isSessionBound,
 resultAfter,
 rooted,
 WORD,
 type Rejection,
 type SessionBoundMatcher,
} from "./learn.ts";
import { stripOutputFlags, withoutTrailingFilter } from "./narrowing.ts";
import { CREDENTIAL_PREFIX } from "./scrub.ts";

/** One distinct command delta within a group: the flag units changed, and the sessions/recoveries that showed it. */
export interface CommandDeltaStat {
 added: string[];
 removed: string[];
 sessions: Set<string>;
 n: number;
 ts: number;
 rootless: boolean;
}

/** The command-delta fields mine()'s failure groups carry (#74). */
export interface CommandDeltaGroup {
 tool: string;
 sig: string;
 rootedCount: number;
 /** first admitted failure text — errorPattern source for group-level candidates */
 text: string;
 /** recoveries where both calls carried a command */
 cmdDeltaObs: number;
 cmdDeltas: Map<string, CommandDeltaStat>;
}
/** A flag that names or carries a secret is never emitted, not even inside a hint body
 * (#74 privacy): a leading `auth…` OR any secret word as a `-`/`_`-separated segment of
 * the name (`--token`, `--client-secret`, `--db_password`) screens the whole unit, so its
 * value is never copied into a persisted hint either. */
const SECRET_SEGMENT = /(?:^|[-_])(?:auth|oauth|bearer|credentials?|token|password|passwd|pwd|pass|passphrase|authorization|cookie|secret|secretkey|key|apikey)(?:$|[-_=])/i;
const secretFlag = (name: string): boolean => SECRET_SEGMENT.test(name.replace(/^-+/, "").replace(/=.*$/, ""));
/** Credential-shaped flag values (`--header X-API-Key:…`, `--user admin:…`, `sk-…`, `ghp_…`) are
 * never emitted (#74 privacy). The credential families come from scrub.ts's ONE shared list
 * (CREDENTIAL_PREFIX): this screen refuses a value on the family prefix alone — no length
 * rules — so the scrubber and this refusal screen can never diverge on what a credential is. */
const secretValue = (val: string): boolean => val.includes(":") || CREDENTIAL_PREFIX.test(val) || SECRET_SEGMENT.test(val);
/** At most this many flag units per side: a "small set" of flag tokens, never a rewrite. */
const MAX_UNITS = 2;
/** An observable recovery that no flag delta explains: counts against every delta in the group. */
const NONE: { added: string[]; removed: string[] } = { added: [], removed: [] };

/** A unit may carry WORD-shaped name and value (WORD has no separators, so no path or
 * home shortcut can slip through), never a secret-looking flag or credential value, an env
 * assignment (`FOO=bar`), or a session-bound handle (`--from term_…`). Reused guards, not a second parser. */
function emittable(name: string, value?: string, sessionBound?: readonly SessionBoundMatcher[]): boolean {
 const attached = value === undefined ? /^-[^=]*=(.+)$/.exec(name)?.[1] : undefined;
 const val = value ?? attached;
 if (!WORD.test(name) || secretFlag(name) || isSessionBound(name, sessionBound)) return false;
 return val === undefined || (WORD.test(val) && !secretValue(val) && !isSessionBound(val, sessionBound) && !ENV_ASSIGN.test(val));
}

/** Parse a changed mid-region into at most MAX_UNITS flag units, pairing a flag with the
 * WORD-shaped token right after it as its value. undefined when any token is not
 * flag-shaped or not emittable — a positional, reorder, pipe or screened token is never
 * a command delta (#74 fail-closed). */
function unitsOf(mid: string[], sessionBound?: readonly SessionBoundMatcher[]): string[] | undefined {
 const units: string[] = [];
 for (let i = 0; i < mid.length;) {
  const name = mid[i]!;
  if (!name.startsWith("-") || name === "-" || name === "--") return undefined; // bare "-" / "--" separators are not flags
  i++;
  let value: string | undefined;
  const next = mid[i];
  if (next !== undefined && !next.startsWith("-") && WORD.test(next)) {
   value = next;
   i++;
  }
  if (!emittable(name, value, sessionBound)) return undefined;
  // one canonical spelling (`--env test`): the "=" form and the space form are one unit,
  // one delta key and one body, whichever spelling a session's recovery used
  const eqForm = value === undefined ? /^(-+)([^=]+)=([^=]+)$/.exec(name) : null;
  units.push(eqForm !== null ? `${eqForm[1]}${eqForm[2]} ${eqForm[3]}` : value === undefined ? name : `${name} ${value}`);
 }
 return units.length > MAX_UNITS ? undefined : units;
}

/** Comparable token list: cleaned, then #42's output-only riders removed (one trailing
 * read-only filter pipe, output-only flags) — they change what a run PRINTS, never what
 * fixed the error, so a delta that is only riders compares as an unchanged command. */
function comparable(cmd: string): string[] {
 return stripOutputFlags(cleanCommand(withoutTrailingFilter(cmd)).split(/\s+/)).filter((t) => t !== "");
}

/**
 * The flag delta between a failing command and its recovery: retained tokens must be
 * IDENTICAL — longest common prefix + suffix, so any reorder or structural change
 * (program, positional, pipe, redirect, chain) lands in the middle region and fails —
 * and each middle may hold at most MAX_UNITS emittable flag units. EMPTY when the
 * commands are unchanged, the flags only moved (added and removed units are the same
 * set), or the change is not purely flag-shaped: an observable recovery that counts
 * against every command delta in the group.
 */
const longflag = (t: string | undefined): boolean => t !== undefined && t.startsWith("--") && t !== "--";
const wordish = (t: string | undefined): boolean => t !== undefined && !t.startsWith("-") && WORD.test(t);

export function commandDeltaOf(failCmd: string, okCmd: string, sessionBound?: readonly SessionBoundMatcher[]): { added: string[]; removed: string[] } {
 const a = comparable(failCmd);
 const b = comparable(okCmd);
 let p = 0;
 while (p < a.length && p < b.length && a[p] === b[p]) p++;
 let s = 0;
 while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
 // a raw-token cut may split a unit: the token right after a shared LONG flag may be
 // its value (`--env dev` → `--env prod` would otherwise diff only `dev`/`prod`, and
 // the value alone is not flag-shaped), so back the cut up until the pair sits whole
 // inside the changed middle where unitsOf judges it as one unit. A short flag has no
 // explicit flag+value rule, so the cut stays put: the positional middle then fails
 // unitsOf and the whole change fails closed to NONE (#87 F2 — `a.py -v in.txt` →
 // `a.py -v data.txt` is a positional change, never `-v data.txt` flag evidence)
 while (p > 0 && longflag(a[p - 1]) && (wordish(a[p]) || wordish(b[p]))) p--;
 const removed = unitsOf(a.slice(p, a.length - s), sessionBound);
 const added = unitsOf(b.slice(p, b.length - s), sessionBound);
 if (removed === undefined || added === undefined) return NONE;
 if ([...added].sort().join("\u0000") === [...removed].sort().join("\u0000")) return NONE; // flags only moved
 return { added, removed };
}

/**
 * #74 observation hook at mine()'s failure scan: the failing call's command vs the NEXT
 * same-tool success in the same session (within RECOVERY_SPAN own-session rows — the
 * same pairing argDelta uses; same-tool failures in between do not disqualify). Skipped
 * entirely when that recovery's argument keys changed: the #56 key delta owns it.
 */
export function observeCommandDelta(
 g: CommandDeltaGroup,
 sm: { row: LogRow; segment: string }[],
 from: number,
 tool: string,
 call: Extract<LogRow, { kind: "tool" }>,
 keyDelta: { added: string[]; removed: string[] } | undefined,
 sessionBound?: readonly SessionBoundMatcher[],
): void {
 if (keyDelta !== undefined && keyDelta.added.length + keyDelta.removed.length > 0) return;
 const origin = sm[from]!;
 let slots = 0;
 for (let j = from + 1; j < sm.length && slots < RECOVERY_SPAN; j++) {
  const { row, segment } = sm[j]!;
  if (segment !== origin.segment) continue;
  slots++;
  if (row.kind !== "tool" || row.tool !== tool || row.call === undefined) continue;
  const rr = resultAfter(sm, j, callKey(row));
  if (rr === undefined || rr.error) continue; // never ran, or not yet the next success
  if (row.command === undefined || call.command === undefined) return; // unobservable
  const { added, removed } = commandDeltaOf(call.command, row.command, sessionBound);
  g.cmdDeltaObs++;
  if (added.length + removed.length === 0) return;
  const key = JSON.stringify([added, removed]);
  const e = g.cmdDeltas.get(key) ?? { added, removed, sessions: new Set<string>(), n: 0, ts: 0, rootless: false };
  e.sessions.add(segment);
  e.n++;
  e.ts = Math.max(e.ts, origin.row.ts);
  e.rootless ||= !rooted(row) || !rooted(rr) || !rooted(origin.row) || !rooted(call);
  g.cmdDeltas.set(key, e);
  return;
 }
}

/**
 * #74 mint: the #56 gates over the group's command-observable recoveries — the same
 * flag delta in ≥ ADMIT_SESSIONS sessions covering ≥ DELTA_RECOVERY_SHARE of them.
 * Bodies reuse deltaBody's contract ("This error was resolved by adding `--env test`."),
 * so the replay judge and harvest parse them back unchanged.
 */
export function commandDeltaCandidates(
 g: CommandDeltaGroup,
 why?: (r: Rejection) => void,
): { on: "result"; field: "text"; source: string; body: string; tool: string; ts: number; sig: string; rootless: boolean; evidence: string }[] {
 const out: { on: "result"; field: "text"; source: string; body: string; tool: string; ts: number; sig: string; rootless: boolean; evidence: string }[] = [];
 for (const d of g.cmdDeltas.values()) {
  const body = deltaBody(d.added, d.removed);
  if (d.sessions.size < ADMIT_SESSIONS || d.n < DELTA_RECOVERY_SHARE * g.cmdDeltaObs) {
   why?.({ gate: "delta", source: errorPattern(g.text)!, body, detail: `same command delta in ${d.sessions.size} sessions, ${d.n} of ${g.cmdDeltaObs} command-observable recoveries` });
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
   evidence: `command delta in ${d.sessions.size} sessions, ${d.n} of ${g.cmdDeltaObs} observable recoveries`,
  });
 }
 return out;
}
