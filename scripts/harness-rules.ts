// The bounded harness-rule reader shared by scripts/harness-loop.ts and scripts/seed-harness.ts: the same per-file
// (64 KiB), aggregate (4 MiB) and entry (1,024) bounds as the home loader, regular files only (a link or non-file is
// refused), parsed the way the loader parses harness rules (parseReflex + harnessProblem). One reader carries one budget,
// so every file it reads counts against the same bounds.
import { lstatSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { readBounded } from "../src/core/load.ts";
import { harnessProblem, parseReflex } from "../src/core/parse.ts";
import type { Reflex } from "../src/types.ts";

export const MAX_RULE_BYTES = 64 * 1024;
export const MAX_RULE_TOTAL_BYTES = 4 * 1024 * 1024;
export const MAX_RULE_ENTRIES = 1024;

export interface ReadRule {
 name: string;
 path: string;
 /** exactly the bytes that were parsed, so a caller can publish them without a second read */
 content: string;
 rule: Reflex;
}

export interface RuleReaderOptions {
 /** how errors name the scan: "harness rule" gives "harness rule scan exceeds 1024 entries" */
 noun: string;
 /** prefix parse/read errors with the file name, and name it in the non-regular-file error */
 named: boolean;
}

export interface RuleReader {
 /** Reads and validates one rule file against the shared budget; throws on any bound, refusal or invalid rule. */
 read(path: string): ReadRule;
 /** Every `.md` file under `dir`, in sorted name order, through `read`. */
 scan(dir: string): ReadRule[];
}

export function createRuleReader({ noun, named }: RuleReaderOptions): RuleReader {
 let bytes = 0;
 let entries = 0;
 const read = (path: string): ReadRule => {
  const name = basename(path);
  const at = (message: string): string => (named ? `${name}: ${message}` : message);
  if (++entries > MAX_RULE_ENTRIES) throw new Error(`${noun} scan exceeds ${MAX_RULE_ENTRIES} entries`);
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_RULE_BYTES) throw new Error(`not a regular rule file of at most 64 KiB${named ? `: ${name}` : ""}`);
  const remaining = MAX_RULE_TOTAL_BYTES - bytes;
  if (remaining < 0) throw new Error(`${noun} bytes exceed loader bounds`);
  const got = readBounded(path, Math.min(MAX_RULE_BYTES, remaining));
  bytes += got.bytes;
  if (got.err) throw new Error(at(got.err));
  const content = got.content!.toString("utf8");
  const rule = parseReflex(content, path, "harness");
  if ("message" in rule) throw new Error(at(rule.message));
  const problem = harnessProblem(rule);
  if (problem) throw new Error(at(problem));
  return { name, path, content, rule };
 };
 return {
  read,
  scan: (dir) =>
   readdirSync(dir)
    .sort()
    .filter((name) => name.endsWith(".md"))
    .map((name) => read(join(dir, name))),
 };
}
