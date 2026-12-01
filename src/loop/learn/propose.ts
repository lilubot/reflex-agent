// `learn()`: turns mined candidates into deduped create proposals (move-only split of learn.ts; behavior unchanged).
import { parseReflex } from "../../core/parse";
import { type LogRow, type Proposal, type Reflex } from "../../types";
import type { Rejection } from "./admission.ts";
import { identityDigest, reflexIdentity, ownRows, rejectedIdentities } from "./identity.ts";
import { mine } from "./mine.ts";
import { learnedPath, renderLearned } from "./render.ts";
import { STOP_LEARNED_CAP, renderStop, stopCandidates } from "./stop.ts";
import type { Candidate } from "./types.ts";

/**
 * `rejected` defaults to every verdict in `rows`; lifecycle passes a narrower set when
 * worktree-local learned files must not inherit a sibling worktree's verdicts.
 */
export function learn(
 rows: LogRow[],
 opts: { root: string; learnedDir: string; key: string; existing: Reflex[]; lane?: string; rejected?: Set<string>; why?: (r: Rejection) => void; sessionBoundPatterns?: readonly string[] },
): Proposal[] {
 const rejected = opts.rejected ?? rejectedIdentities(rows);
 // Lane-aware dedupe (issue #8 gates): a hand-written rule with the same identity still
 // blocks learning, but a learned file only blocks ITS OWN lane — a sibling worktree (or
 // a rooted re-mine beside a lane-less legacy file) must store its own independently
 // evidenced copy. A lane-less mint beside ANY learned copy is inert (suppressed at
 // replay), so it is skipped rather than written.
 const seenHand = new Set<string>();
 const seenLearned = new Map<string, Set<string>>();
 for (const r of opts.existing) {
  const base = reflexIdentity(r);
  if (!r.learned) {
   seenHand.add(base);
   continue;
  }
  const lanes = seenLearned.get(base) ?? new Set<string>();
  lanes.add(r.learnedLane ?? "");
  seenLearned.set(base, lanes);
 }
 const proposals: Proposal[] = [];
 const admit = (c: Candidate, render: (c: Candidate, key: string, lane?: string) => string): boolean => {
  // stamp a lane only on fully rooted evidence: rootless legacy rows prove no worktree,
  // and stamping them here would let the remedy replay in the wrong lane
  const lane = c.rootless ? undefined : opts.lane;
  const path = learnedPath(opts.learnedDir, c, lane);
  const content = render(c, opts.key, lane);
  // validate the FINAL rendered candidate with the canonical parser: a pathological
  // token yields no candidate at all — never a sliced or broadened matcher
  const parsed = parseReflex(content, path, "project");
  if ("message" in parsed) return false;
  if (rejected.has(identityDigest(parsed))) return false; // outcome-verdict tombstone
  const base = reflexIdentity(parsed);
  if (seenHand.has(base)) return false;
  if (lane !== undefined ? seenLearned.get(base)?.has(lane) : seenLearned.has(base)) return false;
  const lanes = seenLearned.get(base) ?? new Set<string>();
  lanes.add(lane ?? "");
  seenLearned.set(base, lanes);
  proposals.push({ kind: "create", path, reason: `learned: ${c.on} candidate — ${c.body.slice(0, 80)}${c.evidence ? ` (${c.evidence})` : ""}`, content });
  return true;
 };
 for (const c of mine(ownRows(rows, opts.root), opts.existing, opts.why, opts.sessionBoundPatterns)) admit(c, renderLearned);
 // learned stop blocks: every incumbent (any state) and every new proposal counts toward the cap
 let room = STOP_LEARNED_CAP - opts.existing.filter((r) => r.learned && r.on === "stop" && r.do === "block").length;
 for (const c of stopCandidates(ownRows(rows, opts.root))) {
  if (room <= 0) break;
  if (admit(c, renderStop)) room--;
 }
 return proposals;
}
