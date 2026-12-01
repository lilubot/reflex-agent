// Semantic rows, invocation correlation, fix/recovery/step/delta search (move-only split of learn.ts; behavior unchanged).
import type { LogRow } from "../../types";
import { provenCommand, recoveryFix, type Remedy } from "../recovery";
import { scrubRow } from "../scrub";
import { WORD, cleanCommand, narrowedRerun, readOnly, related, reusable, type SessionBoundMatcher } from "./command.ts";
import { errorSignature, failureEvidence } from "./signature.ts";

/** The invocation key: within one writer session, the host's toolCallId. */
export const callKey = (row: { call?: string; session?: string }): string => `${row.session ?? ""}\u0000${row.call ?? ""}`;

export interface Semantic {
 row: LogRow;
 /** adjacency segment: the writer's session id ("" for legacy rows) */
 segment: string;
}

/**
 * Proximity is measured over SEMANTIC rows (prompt/tool/result) only: fired/override
 * metadata never occupies a window slot, and adjacency never crosses a writer-session
 * boundary. The file is per-project; multiple sessions and subagents interleave in it.
 */
export function semanticRows(rows: LogRow[]): Semantic[] {
 const out: Semantic[] = [];
 for (const raw of rows) {
  if (raw.kind !== "prompt" && raw.kind !== "tool" && raw.kind !== "result") continue;
  const row = scrubRow(raw);
  out.push({ row, segment: row.session ?? "" });
 }
 return out;
}

/** The correlated outcome of an invocation, scanning forward from `from`; undefined = it never ran. */
export function resultAfter(sm: Semantic[], from: number, key: string): Extract<LogRow, { kind: "result" }> | undefined {
 for (let k = from + 1; k < sm.length; k++) {
  const rr = sm[k]!.row;
  if (rr.kind === "result" && rr.call !== undefined && callKey(rr) === key) return rr;
 }
 return undefined;
}

/** A row proves this worktree only when it carries a root (issue #8). */
export const rooted = (row: LogRow): boolean => "root" in row && row.root !== undefined;

/**
 * The successful fix for the error at semantic index `from`: the first later same-tool
 * call (within 3 semantic rows OF THE SAME SESSION) that is reusable, differs from and
 * relates to the failing commands, is not a narrowed rerun of the failing test runner
 * (issue #36: that rerun is verification), AND whose OWN correlated result succeeded.
 * Foreign-session rows neither pair nor consume a window slot (F4). A call without a
 * result was blocked or never ran — it is skipped, never named as the fix. Returns the
 * cd-stripped command.
 */
export function findFix(sm: Semantic[], from: number, tool: string, failCmds: Set<string>, sessionBound?: readonly SessionBoundMatcher[]): { command: string; rootless: boolean } | undefined {
 const origin = sm[from]!;
 const failed = new Set([...failCmds].map(cleanCommand));
 let slots = 0; // window slots: only this session's own rows count
 for (let j = from + 1; j < sm.length && slots < 3; j++) {
  const { row, segment } = sm[j]!;
  if (segment !== origin.segment) continue;
  slots++;
  if (row.kind !== "tool" || row.tool !== tool || row.call === undefined) continue;
  const fix = cleanCommand(row.command ?? "");
  if (!reusable(fix, sessionBound) || failed.has(fix) || readOnly(fix) || !related(fix, failCmds) || narrowedRerun(fix, failCmds)) continue;
  const rr = resultAfter(sm, j, callKey(row));
  // this attempt's own outcome decides; the fix is only lane-provable when both its
  // command and result rows are rooted (issue #8)
  if (rr) return rr.error ? undefined : { command: fix, rootless: !rooted(row) || !rooted(rr) };
  // no correlated result: blocked/never executed — keep looking, don't name it
 }
 return undefined;
}

/** Same-session rows a proven recovery may span: investigation (reads, greps) before the fix is normal. */
export const RECOVERY_SPAN = 24;

/**
 * Fallback when the 3-row window finds nothing: the agent investigated first. Within
 * RECOVERY_SPAN same-session rows, a failing command is re-run and either SUCCEEDS or fails
 * with a DIFFERENT error signature (the original error is gone; a later one surfaced). The
 * fix is the last reusable, related, successful same-tool call before that retry that is
 * not a narrowed rerun of the failing test runner — that rerun only verifies a fix, so an
 * earlier genuine remedy is retained instead of being overwritten by it (issue #36). A
 * retry that fails with the same signature discards earlier candidates. No such retry → nothing.
 * Issue #43: a retry that PASSES after several distinct candidates (no retry between them)
 * proves only a SEQUENCE, so the credit goes to the last candidate whose own retry already
 * ended this same signature elsewhere in the log (`demonstrated`), never to a later
 * unproven command. `proven` names the single candidate this scan itself demonstrates.
 */
// ponytail: a named fix can still be a step that itself caused the NEXT error (recovery only proves the original signature ended); add an effect signal if that shows up in mined files
export function findRecoveryFix(sm: Semantic[], from: number, tool: string, failCmds: Set<string>, demonstrated: ReadonlySet<string>, sessionBound?: readonly SessionBoundMatcher[]): { fix: Remedy; proven?: string } | undefined {
 const origin = sm[from]!;
 const sig = origin.row.kind === "result" ? errorSignature(origin.row.text) : "";
 const failed = new Set([...failCmds].map(cleanCommand));
 let trail: Remedy[] = []; // candidates since the last same-signature retry
 let slots = 0;
 for (let j = from + 1; j < sm.length && slots < RECOVERY_SPAN; j++) {
  const { row, segment } = sm[j]!;
  if (segment !== origin.segment) continue;
  slots++;
  if (row.kind !== "tool" || row.tool !== tool || row.call === undefined) continue;
  const cmd = cleanCommand(row.command ?? "");
  const rr = resultAfter(sm, j, callKey(row));
  if (!rr) continue; // blocked or never ran: neither a fix nor a retry
  if (failed.has(cmd)) {
   const moved = rr.error && failureEvidence(rr.text) && errorSignature(rr.text) !== sig;
   if (!rr.error || moved) {
    const fix = moved ? trail[trail.length - 1] : recoveryFix(trail, demonstrated); // a moved retry keeps the established last-candidate credit
    const proven = provenCommand(trail);
    if (fix === undefined) return undefined; // nothing preceded this retry
    return proven === undefined ? { fix } : { fix, proven };
   }
   trail = []; // same signature again: candidates before this retry repaired nothing
   continue;
  }
  if (narrowedRerun(cmd, failCmds)) continue; // issue #36: verification between remedy and retry — neither a remedy nor the retry
  if (!rr.error && reusable(cmd, sessionBound) && !readOnly(cmd) && related(cmd, failCmds)) trail.push({ command: cmd, rootless: !rooted(row) || !rooted(rr) });
 }
 return undefined;
}
/** A recovery longer than this is exploration, not a procedure (#59). */
const MAX_STEPS = 4;

/**
 * Every related, successful, reusable same-tool command between a failure and the first
 * PASSING retry of a failing command, in order (SPEC §10.1 "chain"). A retry that fails
 * again with the SAME admissible signature discards the steps so far — they repaired
 * nothing; one that fails with a DIFFERENT signature does not: the original error is gone
 * and a second stage surfaced (codegen → config). No passing retry, or more than MAX_STEPS
 * steps, is no proven procedure. One session's list is only a candidate:
 * procedureCandidates keeps the steps that recur across sessions, so one-off investigation
 * commands drop out.
 */
export function recoverySteps(sm: Semantic[], from: number, tool: string, failCmds: Set<string>, sig: string, sessionBound?: readonly SessionBoundMatcher[]): { steps: string[]; rootless: boolean } | undefined {
 const origin = sm[from]!;
 const failed = new Set([...failCmds].map(cleanCommand));
 let steps: string[] = [];
 let rootless = false;
 let slots = 0;
 for (let j = from + 1; j < sm.length && slots < RECOVERY_SPAN; j++) {
  const { row, segment } = sm[j]!;
  if (segment !== origin.segment) continue;
  slots++;
  if (row.kind !== "tool" || row.tool !== tool || row.call === undefined) continue;
  const cmd = cleanCommand(row.command ?? "");
  const rr = resultAfter(sm, j, callKey(row));
  if (!rr) continue; // blocked or never ran: neither a step nor a retry
  if (failed.has(cmd)) {
   if (!rr.error) return steps.length > 0 && steps.length <= MAX_STEPS ? { steps, rootless: rootless || !rooted(row) || !rooted(rr) } : undefined;
   // the SAME failure again means those steps did not fix it; a DIFFERENT failure means the
   // first one is gone and the procedure continues (two-stage setup: codegen → config)
   if (!(failureEvidence(rr.text) && errorSignature(rr.text) !== sig)) {
    steps = [];
    rootless = false;
   } else rootless ||= !rooted(row) || !rooted(rr);
   continue;
  }
  if (narrowedRerun(cmd, failCmds)) continue; // issue #36: verification between remedy and retry
  if (!rr.error && reusable(cmd, sessionBound) && !readOnly(cmd) && related(cmd, failCmds) && !steps.includes(cmd)) {
   steps.push(cmd);
   rootless ||= !rooted(row) || !rooted(rr);
  }
 }
 return undefined;
}

/** Keep the longest order-consistent common chain, preferring earliest first-session positions. */
export function commonSteps(lists: string[][]): string[] {
 const steps = (lists[0] ?? []).filter((s) => lists.every((l) => l.includes(s)));
 if (steps.length <= 1) return steps;
 const lengths = steps.map(() => 1);
 let longest = 1;
 for (let i = steps.length - 1; i >= 0; i--) {
  for (let j = i + 1; j < steps.length; j++) {
   if (lists.every((l) => l.indexOf(steps[i]!) < l.indexOf(steps[j]!))) {
    lengths[i] = Math.max(lengths[i]!, 1 + lengths[j]!);
   }
  }
  longest = Math.max(longest, lengths[i]!);
 }
 if (longest < 2) return [];
 const chain: string[] = [];
 for (let i = 0; i < steps.length && longest > 0; i++) {
  if (lengths[i] === longest && lists.every((l) => chain.length === 0 || l.indexOf(chain[chain.length - 1]!) < l.indexOf(steps[i]!))) {
   chain.push(steps[i]!);
   longest--;
  }
 }
 return chain;
}

/**
 * Sessions where the failing command PASSED on its first run after related setup commands,
 * i.e. the agent already knew the procedure (it compiled the schema earlier, or remembered)
 * and so never produced the error. Supporting evidence for a group whose command is known
 * to fail: the same setup before a first-run pass is the same procedure seen from the other
 * side. `skip` = sessions already counted as recoveries.
 */
export function ritualSteps(sm: Semantic[], tool: string, failing: string, skip: ReadonlySet<string>, sessionBound?: readonly SessionBoundMatcher[]): Map<string, { steps: string[]; rootless: boolean }> {
 const out = new Map<string, { steps: string[]; rootless: boolean }>();
 const setup = new Map<string, { steps: string[]; rootless: boolean }>();
 const started = new Set<string>();
 for (let j = 0; j < sm.length; j++) {
  const { row, segment } = sm[j]!;
  if (row.kind !== "tool" || row.tool !== tool || row.call === undefined || started.has(segment)) continue;
  const cmd = cleanCommand(row.command ?? "");
  const rr = resultAfter(sm, j, callKey(row));
  if (!rr) continue;
  const mine = setup.get(segment) ?? { steps: [], rootless: false };
  if (cmd === failing) {
   started.add(segment);
   if (!rr.error && !skip.has(segment) && mine.steps.length > 0 && mine.steps.length <= MAX_STEPS) out.set(segment, { steps: mine.steps, rootless: mine.rootless || !rooted(row) || !rooted(rr) });
   continue;
  }
  if (narrowedRerun(cmd, [failing])) continue; // issue #36: verification, not setup
  if (!rr.error && reusable(cmd, sessionBound) && !readOnly(cmd) && related(cmd, [failing]) && !mine.steps.includes(cmd)) {
   mine.steps.push(cmd);
   mine.rootless ||= !rooted(row) || !rooted(rr);
   setup.set(segment, mine);
  }
 }
 return out;
}

export const inOrder = (steps: string[]): string => steps.map((s) => `\`${s}\``).join(", then ");


/**
 * §10.1 argument delta: the failing call's `args` key set vs the NEXT same-tool success in
 * the same session (within RECOVERY_SPAN own-session rows; same-tool failures between do
 * not disqualify — only the next success decides). Undefined when the instance is
 * UNOBSERVABLE: no success within the span, or either call lacks `args` (a legacy or
 * empty-argument row proves nothing about key sets and is never read as "no keys").
 * Both-empty added/removed is an observable recovery with unchanged keys — evidence
 * against every delta in the group.
 */
export function argDelta(sm: Semantic[], from: number, tool: string, failArgs: string[]): { added: string[]; removed: string[]; rootless: boolean } | undefined {
 const origin = sm[from]!;
 let slots = 0;
 for (let j = from + 1; j < sm.length && slots < RECOVERY_SPAN; j++) {
  const { row, segment } = sm[j]!;
  if (segment !== origin.segment) continue;
  slots++;
  if (row.kind !== "tool" || row.tool !== tool || row.call === undefined) continue;
  const rr = resultAfter(sm, j, callKey(row));
  if (rr === undefined || rr.error) continue; // never ran, or not yet the next success
  if (row.args === undefined) return undefined; // success side unobservable
  const had = new Set(failArgs);
  const now = new Set(row.args);
  return {
   added: row.args.filter((k) => !had.has(k)),
   removed: failArgs.filter((k) => !now.has(k)),
   rootless: !rooted(row) || !rooted(rr),
  };
 }
 return undefined;
}

/** Body contract of an argument-delta hint (§10.1); scripts/harvest.ts replays parse this back. */
export function deltaBody(added: string[], removed: string[]): string {
 const sides: string[] = [];
 if (added.length > 0) sides.push(`adding ${added.map((k) => `\`${k}\``).join(", ")}`);
 if (removed.length > 0) sides.push(`removing ${removed.map((k) => `\`${k}\``).join(", ")}`);
 return `This error was resolved by ${sides.join(" and ")}.`;
}

/**
 * Path-tool recovery (read → edit → fail cycles): within 6 same-session rows, another tool
 * touched the same file AND succeeded, then the failing tool succeeded on it. A failed or
 * never-run helper call is never named as the fix. Returns that other tool.
 */
export function findPathFix(sm: Semantic[], from: number, tool: string, path: string): { tool: string; rootless: boolean } | undefined {
 const origin = sm[from]!;
 const target = path.replaceAll("\\", "/").toLowerCase();
 let via: { tool: string; rootless: boolean } | undefined;
 let slots = 0;
 for (let j = from + 1; j < sm.length && slots < 6; j++) {
  const { row, segment } = sm[j]!;
  if (segment !== origin.segment) continue;
  slots++;
  if (row.kind !== "tool" || row.path === undefined || row.path.replaceAll("\\", "/").toLowerCase() !== target) continue;
  if (row.call === undefined) continue;
  const rr = resultAfter(sm, j, callKey(row));
  if (row.tool !== tool) {
   if (via === undefined && rr && !rr.error) via = { tool: row.tool, rootless: !rooted(row) || !rooted(rr) };
   continue;
  }
  if (via === undefined) continue;
  if (rr) return rr.error ? undefined : { tool: via.tool, rootless: via.rootless || !rooted(row) || !rooted(rr) };
 }
 return undefined;
}

/** First two plain words of the cd-stripped command: the shape a prevention hint matches. */
export function shapeOf(cmd: string): [string, string] | undefined {
 const [a, b] = cleanCommand(cmd).split(/\s+/);
 if (!a || !b || !WORD.test(a) || !WORD.test(b)) return undefined;
 return [a.toLowerCase(), b.toLowerCase()];
}
/** A correction prompt reduced to its instruction: first line, first sentence, leading "no," dropped. */
export function instruction(text: string): string | undefined {
 let s = (text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim().replace(/^(?:no|nope)\b[,.!:;]*\s*/i, "");
 const end = /[.!?](?:\s|$)/.exec(s);
 if (end) s = s.slice(0, end.index + 1);
 s = s.slice(0, 200).trim();
 if (!s) return undefined;
 s = s[0]!.toUpperCase() + s.slice(1);
 return /[.!?]$/.test(s) ? s : `${s}.`;
}
