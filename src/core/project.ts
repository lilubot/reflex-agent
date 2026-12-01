import { createHash } from "node:crypto";
import { join } from "node:path";

export function sha256(text: string): string {
 return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Stable per-project identity: 12-hex of the remote when known, else the root path. */
export function projectKey(root: string, remote?: string): string {
 const target = (remote ?? root)
  .trim()
  .toLowerCase()
  .replace(/\.git$/, "")
  .replace(/\\/g, "/")
  .replace(/\/+$/, ""); // roots routinely arrive with a trailing separator
 return sha256(target).slice(0, 12);
}

/** Worktree comparison: slash-normalized, no trailing separator, case-insensitive on Windows. */
export function normalizeRoot(path: string): string {
 const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
 return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Issue #8 lane identity: a stable digest of the worktree root. Sibling worktrees of one
 * remote share `project.key` (and therefore the learned store) but never a lane, so a
 * remedy mined in one worktree cannot replay in another.
 */
export function laneIdOf(root: string): string {
 const norm = root.replace(/\\/g, "/").replace(/\/+$/, "");
 return sha256(process.platform === "win32" ? norm.toLowerCase() : norm);
}

/**
 * Where learned files live. Default `<home>/learned/<key>` — outside any repo, so a session
 * never dirties the source worktree or rides a `git add -A` (issue #1). `learnedInRepo:
 * true` opts back into `<root>/.reflex/learned` for repos that want learned rules checked in.
 */
export function learnedDirOf(home: string, key: string, root: string, inRepo: boolean): string {
 return inRepo ? join(root, ".reflex", "learned") : join(home, "learned", key);
}
