import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import source from "../data/hosts.json";
import { canonicalJSON, compileHosts, exportHosts, hostProfile, resolveHost } from "../src/core/hosts.ts";
import { toolName } from "../src/claude-code/tools.ts";
import type { HostCapabilities } from "../src/types.ts";

const rule = (range: unknown, capabilities: unknown) => ({ host: "omp", range, capabilities, evidence: ["synthetic fixture"] });
const book = (...rules: unknown[]) => compileHosts({ schemaVersion: 1, rules });

describe("host rulebook", () => {
 test("rejects unknown keys, malformed values and ambiguous precedence", () => {
  expect(() => book(rule("*", { typo: "none" }))).toThrow("HOST_KEY");
  expect(() => book(rule("*", { promptVeto: "none" }), rule("*", { promptVeto: "none" }))).toThrow("HOST_AMBIGUOUS");
  for (const range of [{ min: "01.0.0" }, { min: "1.0" }, { min: "1.0.0-beta" }, { min: "2.0.0", max: "1.0.0" }, { min: "1.0.0", max: "1.0.0" }, { min: "9007199254740992.0.0" }]) expect(() => book(rule(range, { promptVeto: "none" }))).toThrow("HOST_RANGE");
  for (const capabilities of [{ promptVeto: false }, { toolAliases: { Bash: 1 } }, { continuationCaps: { advisory: 0, refusal: 8 } }, { continuationCaps: { advisory: 1.5, refusal: 8 } }, { continuationCaps: { advisory: 8, refusal: -1 } }]) expect(() => book(rule("*", capabilities))).toThrow("HOST_VALUE");
  expect(() => book(rule({ min: "1.0.0", typo: true }, { promptVeto: "none" }))).toThrow("HOST_KEY");
  expect(() => book(rule("*", { continuationCaps: { advisory: 8, refusal: 8, typo: true } }))).toThrow("HOST_KEY");
  expect(() => compileHosts({ schemaVersion: 1, rules: [], typo: true })).toThrow("HOST_KEY");
 });
 test("no match is all unknown, and input is copied and frozen", () => {
  const input = { schemaVersion: 1, rules: [rule({ min: "1.0.0", max: "2.0.0" }, { promptVeto: "none" })] };
  const compiled = compileHosts(input);
  for (const version of [undefined, "invalid", "0.0.0", "2.0.0"]) expect(Object.values(resolveHost(compiled, "omp", version)).every((v) => v === "unknown")).toBe(true);
  expect(Object.isFrozen(compiled.rules[0]?.capabilities)).toBe(true);
  input.rules.length = 0;
  expect(resolveHost(compiled, "omp", "1.0.0").promptVeto).toBe("none");
 });
 test("all existing aliases and arbitrary/inherited names pass correctly", () => {
  const aliases = { Bash: "bash", Read: "read", Write: "write", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Grep: "grep", Glob: "find" };
  for (const [name, canonical] of Object.entries(aliases)) expect(toolName(name)).toBe(canonical);
  for (const name of ["PowerShell", "mcp__server__tool", "toString", "__proto__", "constructor", "bash"]) expect(toolName(name)).toBe(name);
  const compiled = book(rule("*", JSON.parse('{"toolAliases":{"__proto__":"read","toString":"write"}}')));
  expect(resolveHost(compiled, "omp").toolAliases).toEqual(JSON.parse('{"__proto__":"read","toString":"write"}'));
 });
 test("advisory and refusal caps remain separate, version input is launcher-only", () => {
  const previous = process.env.REFLEX_HOST_VERSION;
  try {
   process.env.REFLEX_HOST_VERSION = "not-a-version";
   expect(hostProfile("omp").continuationCaps).toEqual({ advisory: 8, refusal: "unknown" });
   expect(hostProfile("claude-code").continuationCaps).toEqual({ advisory: 8, refusal: 8 });
   expect(hostProfile("omp").nativeToolChoice).toBe("unknown");
  } finally { if (previous === undefined) delete process.env.REFLEX_HOST_VERSION; else process.env.REFLEX_HOST_VERSION = previous; }
 });
 test("artifact JSON-only consumer matches endpoints, interiors, gaps and unknown versions", () => {
  const compiled = book(rule({ min: "1.0.0", max: "2.0.0" }, { promptVeto: "none" }), rule({ min: "3.0.0" }, { stopTiming: "main-final" }));
  const bytes = canonicalJSON(exportHosts(compiled)) + "\n";
  expect(bytes).toBe(canonicalJSON(exportHosts(compiled)) + "\n");
  const artifact = JSON.parse(bytes);
  const validateConsumer = (candidate: { schemaVersion: number; rulebookHash: string }): void => {
   if (candidate.schemaVersion !== 1 || candidate.rulebookHash !== createHash("sha256").update(canonicalJSON(compiled)).digest("hex")) throw new Error("invalid host artifact");
  };
  validateConsumer(artifact);
  expect(() => validateConsumer({ ...artifact, schemaVersion: 2 })).toThrow("invalid host artifact");
  expect(() => validateConsumer({ ...artifact, rulebookHash: "0".repeat(64) })).toThrow("invalid host artifact");
  expect(artifact.schemaVersion).toBe(1);
  expect(artifact.rulebookHash).toBe(createHash("sha256").update(canonicalJSON(compiled)).digest("hex"));
  const numeric = (v: string): number[] => v.split(".").map(Number);
  const cmp = (a: string, b: string): number => { const x = numeric(a), y = numeric(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1; return 0; };
  for (const host of artifact.hosts) {
   expect(host.unknownVersion).toEqual(resolveHost(compiled, host.host));
   for (const segment of host.ranges) {
    const [major, minor, patch] = numeric(segment.min);
    const interior = `${major}.${minor}.${patch! + 1}`;
    const points = [segment.min, ...(segment.max ? [segment.max] : []), ...(!segment.max || cmp(interior, segment.max) < 0 ? [interior] : [])];
    for (const version of points) {
     const selected = host.ranges.find((r: { min: string; max?: string; capabilities: HostCapabilities }) => cmp(version, r.min) >= 0 && (!r.max || cmp(version, r.max) < 0));
     expect(selected.capabilities).toEqual(resolveHost(compiled, host.host, version));
    }
   }
  }
  expect(artifact.hosts.find((h: { host: string }) => h.host === "omp").ranges.map((r: { min: string }) => r.min)).toEqual(["0.0.0", "1.0.0", "2.0.0", "3.0.0"]);
  expect(canonicalJSON(exportHosts(compileHosts(source)))).toBe(canonicalJSON(exportHosts(compileHosts({ ...source, rules: [...source.rules].reverse() }))));
 });
 test("supports bundled pi/codex hosts, lexical export ordering, and extensible custom hosts", () => {
  expect(hostProfile("pi")).toMatchObject({
   toolAliases: {},
   errorFlags: "is-error",
   stopTiming: "main-final",
   promptVeto: "input-handled",
   backgroundResults: "none",
   compactionEvents: "session-events",
   flowResultNormalization: "none",
  });
  expect(hostProfile("codex")).toMatchObject({
   toolAliases: { shell: "bash", exec_command: "bash", apply_patch: "edit" },
   errorFlags: "hook-result",
   stopTiming: "main-final",
   promptVeto: "hook-exit2",
   flowResultNormalization: "none",
  });
  const shippedArtifact = exportHosts(compileHosts(source));
  expect(shippedArtifact.hosts.map((h) => h.host)).toEqual([
   "antigravity",
   "claude-code",
   "codex",
   "hermes",
   "omp",
   "openclaw",
   "pi",
  ]);

  const customBook = compileHosts({
   schemaVersion: 1,
   rules: [
    { host: "windsurf", range: "*", capabilities: { promptVeto: "hook-submit" }, evidence: ["synthetic"] },
    { host: "cursor", range: "*", capabilities: { errorFlags: "hook-result", stopTiming: "main-final" }, evidence: ["synthetic"] },
   ],
  });
  expect(resolveHost(customBook, "cursor")).toMatchObject({ errorFlags: "hook-result", stopTiming: "main-final", promptVeto: "unknown" });
  expect(exportHosts(customBook).hosts.map((h) => h.host)).toEqual(["cursor", "windsurf"]);
  for (const bad of ["", "Cursor", "bad host", "1bad", "-bad"]) {
   expect(() => compileHosts({ schemaVersion: 1, rules: [{ host: bad, range: "*", capabilities: { promptVeto: "none" }, evidence: ["synthetic"] }] })).toThrow("HOST_VALUE");
  }
 });
});
