import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadReflexes, projectKey } from "../../src/core/index.ts";
import { createSandbox } from "../e2e/lib/sandbox.ts";

test("pack index accounts for real fixture files and refuses a partial inventory past the entry bound", () => {
 const sb = createSandbox();
 try {
  const rule = "---\non: prompt\nmatch: indexed\ndo: inject\n---\nIndexed.\n";
  const pack = dirname(sb.writePackFile("index", "rule-0.md", rule));
  for (let i = 1; i < 16; i++) sb.writePackFile("index", `rule-${i}.md`, rule);
  const countFiles = () => readdirSync(pack, { withFileTypes: true }).filter((entry) => entry.isFile()).length;
  const load = () => loadReflexes({ root: sb.repo, home: sb.home, project: { root: sb.repo, key: projectKey(sb.repo) }, isTrusted: () => true });
  expect(countFiles()).toBe(16);
  expect(load().packFiles?.get("index")).toHaveLength(countFiles());

  for (let i = 16; i < 1_025; i++) sb.writePackFile("index", `rule-${i}.md`, rule);
  expect(countFiles()).toBeGreaterThan(1_024);
  const capped = load();
  expect(capped.reflexes.length).toBeLessThan(countFiles());
  expect(capped.packFiles).toBeUndefined();
  expect(capped.stopped).toContain("home");
 } finally { sb.cleanup(); }
});
