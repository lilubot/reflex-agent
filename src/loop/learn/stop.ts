// Unneeded-stop candidates and rendering (move-only split of learn.ts; behavior unchanged).
import type { LogRow } from "../../types";
import { STOP_BODY, isAffirmation, isExcluded, offerOnLastLine, offerShape, stopMatcherSource } from "../offer";
import { scrubRule } from "../scrub";
import { provenance } from "./render.ts";
import { rooted } from "./semantic.ts";
import type { Candidate } from "./types.ts";

/** At most this many learned `on: stop` / `do: block` files exist per project, in any state (docs/ROADMAP.md `unneeded-stop` item 5). */
export const STOP_LEARNED_CAP = 3;
/** Distinct writer sessions with a qualifying offer→affirmation pair before a shape becomes a candidate. */
const STOP_MIN_SESSIONS = 3;

/**
 * Offer→affirmation pairs as shadow stop-block candidates, strongest shape first (ties by shape id). A pair
 * is one session's `stop` row that is a whole (not `sourceTruncated`) offer whose last line carries the shape
 * and whose WHOLE text carries no excluded term, followed by that session's very next `prompt` row being an
 * affirmation with no tool call in between. Session-less rows never pair.
 */
export function stopCandidates(rows: LogRow[]): Candidate[] {
 const shapes = new Map<string, { sessions: Set<string>; ts: number; rootless: boolean }>();
 const pending = new Map<string, { shape: string; ts: number; rootless: boolean } | undefined>();
 for (const r of rows) {
  if (r.kind !== "stop" && r.kind !== "prompt" && r.kind !== "tool") continue;
  if (r.session === undefined) continue;
  if (r.kind === "tool") {
   pending.set(r.session, undefined);
   continue;
  }
  if (r.kind === "stop") {
   const shape = r.sourceTruncated === false && !isExcluded(r.text) ? offerShape(r.text) : undefined;
   pending.set(r.session, shape !== undefined && offerOnLastLine(r.text, shape) ? { shape, ts: r.ts, rootless: !rooted(r) } : undefined);
   continue;
  }
  const offer = pending.get(r.session);
  pending.set(r.session, undefined);
  if (!offer || !isAffirmation(r.text)) continue;
  const s = shapes.get(offer.shape) ?? { sessions: new Set<string>(), ts: 0, rootless: false };
  s.sessions.add(r.session);
  s.ts = Math.max(s.ts, offer.ts, r.ts);
  if (offer.rootless || !rooted(r)) s.rootless = true;
  shapes.set(offer.shape, s);
 }
 return [...shapes]
  .filter(([, s]) => s.sessions.size >= STOP_MIN_SESSIONS)
  .sort(([ia, a], [ib, b]) => b.sessions.size - a.sessions.size || (ia < ib ? -1 : ia > ib ? 1 : 0))
  .map(([id, s]) => ({ on: "stop", field: "text", source: stopMatcherSource(id), body: STOP_BODY, tool: "stop", ts: s.ts, sig: id, rootless: s.rootless, evidence: `offer accepted in ${s.sessions.size} sessions` }));
}

/** A learned stop block: shadow, once: session, data-only footer — shadow first, never auto-promoted by inject-only. */
export function renderStop(c: Candidate, key: string, lane?: string): string {
 return scrubRule(`---\non: stop\nmatch: ${c.field}~${c.source}\ndo: block\nonce: session\nstate: shadow\n---\n${c.body}\n\n${provenance(c, key, lane)}\n`);
}
