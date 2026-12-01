// Labelled precision/recall corpus for the shipped packs (#16, #18, #20).
// Every row runs the real loader + evaluator over the real `packs/` directory and pins the
// EXACT set of rules that fire, so a broadened pattern (false positive) and a narrowed one
// (missed guard) both fail. Captured outputs are verbatim from real tools, not paraphrases.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { evaluate } from "../../src/core/evaluate.ts";
import { loadReflexes } from "../../src/core/load.ts";
import { projectKey } from "../../src/core/project.ts";
import { DEFAULT_CONFIG } from "../../src/types.ts";

const home = mkdtempSync(join(tmpdir(), "reflex-packs-home-"));
const root = mkdtempSync(join(tmpdir(), "reflex-packs-root-"));
// The export-ignored fleet-release-policy pack is not shipped; its corpus is test/packs/fleet-release-policy.jsonl.
cpSync(join(import.meta.dir, "..", "..", "packs"), join(home, "packs"), { recursive: true, filter: (p) => basename(p) !== "fleet-release-policy" });
writeFileSync(join(root, "package.json"), "{}"); // wakes node-pnpm
writeFileSync(join(root, "pyproject.toml"), ""); // wakes python-uv
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
const config = { ...DEFAULT_CONFIG, injectBudget: 100_000 };

/**
 * The corpus lives in conformance/packs.jsonl: one row = one signal and the EXACT set of rule ids that must fire, plus the verdict.
 */
type Row = { label?: string; event: "tool" | "result"; fields: Record<string, string>; fired: string[]; verdict: "block" | "ask" | "none" };
const rows: Row[] = readFileSync(join(import.meta.dir, "..", "..", "conformance", "packs.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as Row);

describe("shipped packs — labelled precision corpus", () => {
  test("every shipped rule loads cleanly", () => {
    expect(loaded.errors).toEqual([]);
    expect(loaded.stopped).toEqual([]);
  });

  test.each(rows.map((r) => [r.label ?? r.fields.command ?? r.fields.path ?? r.fields.text, r] as const))("%s", (_name, row) => {
    const v = evaluate(loaded.reflexes, { event: row.event, fields: row.fields }, config);
    expect(v.fired.map((f) => f.reflex.id).sort()).toEqual(row.fired);
    expect(v.block ? "block" : v.ask ? "ask" : "none").toBe(row.verdict);
  });
});
