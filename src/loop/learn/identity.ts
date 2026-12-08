// Canonical candidate identity, tombstones and worktree row scoping (move-only split of learn.ts; behavior unchanged).
import { normalizeRoot, sha256 } from "../../core/project";
import { DEFAULT_FIELD, type FlowMatcher, type LogRow, type Reflex } from "../../types";

/**
 * One canonical candidate identity: the effective field (what the matcher will
 * actually run against), event, final regex source, and body — serialized one
 * way for BOTH dedupe and the filename digest. Words in the filename are
 * decoration; this identity is the name.
 */
export const identityOf = (on: string, field: string, source: string, body: string): string =>
 JSON.stringify([on, field, source, body]);

function matcherKey(m: FlowMatcher): unknown {
 switch (m.kind) {
  case "regex":
   return [m.field, m.source];
  case "cmd":
   return ["cmd", m.pattern];
  case "glob":
   return ["glob", m.pattern];
  case "args":
   return [`args.${m.path.join(".")}`, m.source];
  case "lines":
   return ["lines", m.mode, m.min, m.field, m.source];
  case "and":
   return ["and", m.matchers.map(matcherKey)];
  case "or":
   return ["or", m.matchers.map(matcherKey)];
 }
}

/** Keep historical regex identities exact; predicates and v1.1/compound lists have their own tagged identities. */
export const reflexIdentity = (r: Pick<Reflex, "on" | "match" | "unless" | "body">): string => {
 const base: unknown = r.match.kind === "regex" && !r.unless
  ? identityOf(r.on, r.match.field ?? DEFAULT_FIELD[r.on], r.match.source, r.body)
  : r.match.kind === "and" && !r.unless && r.match.matchers.every((m) => m.kind === "regex")
  ? JSON.stringify([r.on, "and", r.match.matchers.map((m) => [m.kind === "regex" ? m.field : undefined, m.kind === "regex" ? m.source : ""]), r.body])
  : r.match.kind === "llm" && !r.unless
  ? JSON.stringify([r.on, "llm", r.match.predicate, r.match.prefilter ?
     [r.match.prefilter.field ?? DEFAULT_FIELD[r.on], r.match.prefilter.source] : null, r.body])
  : JSON.stringify([
     r.on,
     r.match.kind === "llm"
      ? ["llm", r.match.predicate, r.match.prefilter ? [r.match.prefilter.field ?? DEFAULT_FIELD[r.on], r.match.prefilter.source] : null]
      : matcherKey(r.match),
     ...(r.unless ? [matcherKey(r.unless)] : []),
     r.body,
    ]);
 return typeof base === "string" ? base : JSON.stringify(base);
};

/** 16-hex digest of a reflex's canonical identity: the `verdict` tombstone key (file names add the lane, so they differ). */
export const identityDigest = (r: Pick<Reflex, "on" | "match" | "unless" | "body">): string =>
 sha256(reflexIdentity(r)).slice(0, 16);

/**
 * Identities that outcome evidence already removed: never mined, published, or promoted again.
 * With `root`, verdicts written by a different worktree are ignored (rootless ones still count).
 */
export function rejectedIdentities(rows: LogRow[], root?: string): Set<string> {
 const own = root === undefined ? undefined : normalizeRoot(root);
 const out = new Set<string>();
 for (const r of rows) {
  if (r.kind !== "verdict") continue;
  if (own !== undefined && r.root !== undefined && normalizeRoot(r.root) !== own) continue;
  out.add(r.identity);
 }
 return out;
}

/** Rows this worktree may mine: one log per REMOTE hash, so a sibling worktree's rows share the file; rootless legacy rows stay usable. */
export const ownRows = (rows: LogRow[], root: string): LogRow[] => {
 const own = normalizeRoot(root);
 return rows.filter((r) => !("root" in r) || r.root === undefined || normalizeRoot(r.root) === own);
};
