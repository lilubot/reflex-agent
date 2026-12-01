import type { ReflexState } from "../types";
import { randomUUID } from "node:crypto";

/** Change identity on each applied transition, preserving body and line endings. */
export function renewLifecycleEpoch(content: string): string {
 const ls = content.split("\n");
 for (let i = 1; i < ls.length; i++) {
  const line = ls[i]!;
  if (line.trim() === "---") {
   ls.splice(i, 0, `lifecycle: ${randomUUID()}${line.endsWith("\r") ? "\r" : ""}`);
   return ls.join("\n");
  }
  if (/^\s*lifecycle\s*:/.test(line)) {
   ls[i] = `lifecycle: ${randomUUID()}${line.endsWith("\r") ? "\r" : ""}`;
   return ls.join("\n");
  }
 }
 return content;
}

// Hand-written frontmatter access (`key: value` lines between `---` fences).
// Lives here (not in core) because applyProposal must edit `state:` without a
// full reparse, and must keep every other byte of the file identical — users
// hand-edit these files and CRLF must survive round-trips.

/** Reads a single `key: value` field from the frontmatter, or undefined. */
export function fmField(content: string, key: string): string | undefined {
 const ls = content.split("\n");
 if (ls[0]?.trim() !== "---") return undefined;
 for (let i = 1; i < ls.length; i++) {
  const line = ls[i]!;
  if (line.trim() === "---") break;
  const colon = line.indexOf(":");
  if (colon > 0 && line.slice(0, colon).trim() === key) return line.slice(colon + 1).trim();
 }
 return undefined;
}



/**
 * Rewrites only the `state:` line (its original line ending is preserved).
 * When absent, inserts `state: <v>` after the `do:` line, or before the closing
 * fence when there is no `do:` line. Content without frontmatter is returned unchanged.
 */
export function setFrontmatterState(content: string, state: ReflexState): string {
 const ls = content.split("\n");
 if (ls[0]?.trim() !== "---") return content;
 let end = ls.length; // index of closing fence (or EOF for a degenerate file)
 for (let i = 1; i < ls.length; i++) {
  if (ls[i]!.trim() === "---") {
   end = i;
   break;
  }
 }
 const eolOf = (line: string): string => (line.endsWith("\r") ? "\r" : "");
 for (let i = 1; i < end; i++) {
  const line = ls[i]!;
  if (/^\s*state\s*:/.test(line)) {
   ls[i] = `state: ${state}${eolOf(line)}`;
   return ls.join("\n");
  }
 }
 for (let i = 1; i < end; i++) {
  if (/^\s*(?:do|start)\s*:/.test(ls[i]!)) {
   ls.splice(i + 1, 0, `state: ${state}${eolOf(ls[i]!)}`);
   return ls.join("\n");
  }
 }
 ls.splice(end, 0, `state: ${state}${eolOf(ls[end] ?? "")}`);
 return ls.join("\n");
}
