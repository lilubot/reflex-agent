// Adapter regression for #259/#260: a path-pinned tool rule sees every edit argument shape
// (plain path, file_path, paths array, hashline header in input) with selectors stripped.
// User scope needs no trust ceremony; drives the shared fake host like command.test.ts.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { projectKey } from "../../src/core/index.ts";
import reflex from "../../src/omp/index.ts";
import type { LogRow } from "../../src/types.ts";
import { heldBlock, makePi } from "./fake-host.ts";

let home = "";
let repo = "";
let oldEnv: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "reflex-home-"));
  repo = mkdtempSync(join(tmpdir(), "reflex-repo-"));
  mkdirSync(join(repo, ".reflex"), { recursive: true });
  oldEnv = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
  writeFileSync(join(home, "scratch.md"), "---\non: tool\nmatch: path~SCRATCH\\.md$\ndo: block\n---\nNo scratch writes.\n");
});

afterEach(() => {
  if (oldEnv === undefined) delete process.env.REFLEX_HOME;
  else process.env.REFLEX_HOME = oldEnv;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

test("a path-pinned rule blocks every target shape and strips selectors (#259/#260)", async () => {
  const fake = makePi(repo);
  reflex(fake.pi);
  await fake.emit("session_start", {});
  const blocked = { block: true, reason: "No scratch writes.\n— reflex user/scratch" };
  expect(await fake.emit("tool_call", { toolName: "edit", input: { input: "[SCRATCH.md#A1B2]\nPUT 1.=1:\n+x" } })).toEqual(heldBlock("No scratch writes.", "user/scratch"));
  expect(await fake.emit("tool_call", { toolName: "edit", input: { paths: ["SCRATCH.md"], input: "PUT 1.=1:\n+x" } })).toEqual(heldBlock("No scratch writes.", "user/scratch"));
  expect(await fake.emit("tool_call", { toolName: "edit", input: { path: "SCRATCH.md#A1B2" } })).toEqual(blocked);
  expect(await fake.emit("tool_call", { toolName: "read", input: { path: "SCRATCH.md:1-5" } })).toEqual(blocked);
  expect(await fake.emit("tool_call", { toolName: "edit", input: { path: "OTHER.md" } })).toBeUndefined();
  // the log row carries the derived plain path too, never the selector or the raw body
  const rows = readFileSync(join(home, "log", `${projectKey(repo)}.jsonl`), "utf-8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogRow);
  expect(rows.filter((r) => r.kind === "tool").map((r) => r.path)).toEqual([
    "SCRATCH.md", "SCRATCH.md", "SCRATCH.md", "SCRATCH.md", "OTHER.md",
  ]);
});
