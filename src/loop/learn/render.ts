// Learned-file rendering: slug, provenance footer, bytes and storage path (move-only split of learn.ts; behavior unchanged).
import { join } from "node:path";
import { sha256 } from "../../core/project";
import { scrubRule } from "../scrub";
import { identityOf } from "./identity.ts";
import type { Candidate } from "./types.ts";

/** kebab-case of the first 6 body words — human decoration only, identity lives in the digest. */
function slug(body: string): string {
 const words = body
  .toLowerCase()
  .split(/\s+/)
  .slice(0, 6)
  .map((w) => w.replace(/[^a-z0-9]/g, ""))
  .filter(Boolean);
 return words.length ? words.join("-") : "learned";
}

/**
 * Data-only provenance footer for humans; the loader strips it from `body` (SPEC §1), so it
 * never injects and never enters the dedupe key.
 */
export function provenance(c: Pick<Candidate, "ts" | "tool" | "sig">, key: string, lane?: string): string {
 return `<!-- reflex: learned ${new Date(c.ts).toISOString()} · project=${key} · tool=${c.tool} · sig=${c.sig.replace(/-->/g, "").slice(0, 120)}${lane ? ` · lane=${lane}` : ""} -->`;
}

/** Learned-file bytes: shadow, once: session, data-only footer (+ lane stamp, issue #8). Shared with distill. */
export function renderLearned(c: Pick<Candidate, "on" | "field" | "source" | "body" | "ts" | "tool" | "sig">, key: string, lane?: string): string {
 // no match-length slicing: an overlong escaped source fails parseReflex in learn()
 // and yields NO candidate — never a silently broadened matcher (SPEC §16)
 return scrubRule(`---\non: ${c.on}\nmatch: ${c.field}~${c.source}\ndo: inject\nonce: session\nstate: shadow\n---\n${c.body}\n\n${provenance(c, key, lane)}\n`);
}

/**
 * Storage identity includes the lane, so sibling lanes keep separate files and a lane-stamped
 * re-mine never collides with (or overwrites) a legacy lane-less file.
 */
export const learnedPath = (learnedDir: string, c: Pick<Candidate, "on" | "field" | "source" | "body">, lane?: string): string =>
 join(learnedDir, `${slug(c.body)}-${sha256(identityOf(c.on, c.field, c.source, c.body) + (lane ? `|${lane}` : "")).slice(0, 16)}.md`);
