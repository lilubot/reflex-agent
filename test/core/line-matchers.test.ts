import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { regexMatches } from "../../src/core/evaluate.ts";
import { loadReflexes } from "../../src/core/load.ts";
import { projectKey } from "../../src/core/project.ts";
import { parseMatcher, parseReflex } from "../../src/core/parse.ts";
import { reflexIdentity } from "../../src/loop/learn/identity.ts";
import type { Reflex } from "../../src/types.ts";

const rule = (frontmatter: string): Reflex => {
  const r = parseReflex(`---\n${frontmatter}\n---\nbody`, "/r.md", "project");
  if ("message" in r) throw new Error(r.message);
  return r;
};
const loadError = (frontmatter: string): string => {
  const r = parseReflex(`---\n${frontmatter}\n---\nbody`, "/r.md", "project");
  if (!("message" in r)) throw new Error("expected load error");
  return r.message;
};
const stop = (fields: Record<string, string>) => ({ event: "stop" as const, fields });
const lines = (...l: string[]) => l.join("\n");

describe("line matchers: parse", () => {
  test("count and repeat forms parse to a lines matcher", () => {
    const c = parseMatcher("count>=3:session_tools~^bash gh (pr|run) checks");
    expect(c).toMatchObject({ kind: "lines", mode: "count", min: 3, field: "session_tools", source: "^bash gh (pr|run) checks" });
    const r = parseMatcher("repeat>=2:tools~^bash gh pr checks");
    expect(r).toMatchObject({ kind: "lines", mode: "repeat", min: 2, field: "tools" });
    expect(parseMatcher("count>=1000:tools~x")).toMatchObject({ kind: "lines", min: 1000 });
  });

  test("regex payload may contain >=, ~, commas and pipes", () => {
    const m = parseMatcher("count>=2:tools~a>=b~c{1,2}|d");
    expect(m).toMatchObject({ kind: "lines", source: "a>=b~c{1,2}|d" });
  });

  test.each([
    ["count>=1:tools~x", "range"],
    ["count>=1001:tools~x", "range"],
    ["count>=0:tools~x", "range"],
    ["count>=:tools~x", "range"],
    ["count>=3", "line matcher"],
    ["count>=x:tools~x", "line matcher"],
    ["count>=3:tools", "line matcher"],
    ["count>=3:text~x", "tools"],
    ["count>=3:tool_calls~x", "tools"],
    ["repeat>=3:tools~", "no regex"],
    ["count>=3:tools~" + "a".repeat(2000), "cap"],
    ["count>=3:tools~(", "invalid"],
    ["count>=3:tools~(a+)+$", "invalid"],
  ])("rejects %s", (raw, fragment) => {
    const m = parseMatcher(raw);
    expect(typeof m).toBe("string");
    expect(m as string).toContain(fragment);
  });

  test("non-stop events and non-line fields are load errors", () => {
    expect(loadError("on: tool\nmatch: count>=3:session_tools~x\ndo: inject")).toContain("session_tools");
    expect(loadError("on: prompt\nmatch: count>=3:tools~x\ndo: inject")).toContain("tools");
    expect(loadError("on: stop\nmatch: count>=3:text~x\ndo: inject")).toContain("tools");
    expect(loadError("on: stop\nmatch: count>=3:tools~(a+)+$\ndo: inject")).toContain("invalid");
    expect(loadError("on: stop\nmatch: count>=1:tools~x\ndo: inject")).toContain("2..1000");
    expect(loadError("on: stop\nmatch: tool_calls~^1$, count>=3:text~x\ndo: inject")).toContain("tools");
    expect(loadError("on: stop\nmatch: count>=3:tools~x\nunless: count>=3:text~x\ndo: inject")).toContain("tools");
  });
});

describe("line matchers: eval", () => {
  const count = rule("on: stop\nmatch: count>=3:session_tools~^bash gh (pr|run) checks\ndo: inject");
  const repeat = rule("on: stop\nmatch: repeat>=3:session_tools~^bash gh pr checks\ndo: inject");

  test("count fires on 3 non-adjacent matching lines, not on 2", () => {
    const three = lines("bash gh pr checks 1", "read a.ts", "bash gh run checks 2", "edit b.ts", "bash gh pr checks 3");
    const two = lines("bash gh pr checks 1", "read a.ts", "bash gh run checks 2", "edit b.ts", "bash ls");
    expect(regexMatches(count, stop({ session_tools: three }))).toBe(true);
    expect(regexMatches(count, stop({ session_tools: two }))).toBe(false);
  });

  test("count is case-insensitive per the regex; empty lines are ignored", () => {
    const r = rule("on: stop\nmatch: count>=2:tools~^BASH x\ndo: inject");
    expect(regexMatches(r, stop({ tools: "\n\nbash x\n\n\nbash x\n" }))).toBe(true);
    expect(regexMatches(r, stop({ tools: "bash x\n\n\nbash y" }))).toBe(false);
  });

  test("anchors apply per line, not per field", () => {
    const r = rule("on: stop\nmatch: count>=2:tools~^a$\ndo: inject");
    expect(regexMatches(r, stop({ tools: "a\na\nb" }))).toBe(true);
    expect(regexMatches(r, stop({ tools: "a\nab\nba" }))).toBe(false);
  });

  test("repeat fires on 3 identical lines, not on 3 differing ones, exact and case-sensitive", () => {
    expect(regexMatches(repeat, stop({ session_tools: lines("bash gh pr checks 7", "x", "bash gh pr checks 7", "bash gh pr checks 7") }))).toBe(true);
    expect(regexMatches(repeat, stop({ session_tools: lines("bash gh pr checks 7", "bash gh pr checks 8", "bash gh pr checks 9") }))).toBe(false);
    expect(regexMatches(repeat, stop({ session_tools: lines("bash gh pr checks 7", "bash gh pr checks 7", "bash GH pr checks 7") }))).toBe(false);
  });

  test("repeat counts only regex-matching lines", () => {
    expect(regexMatches(repeat, stop({ session_tools: lines("bash ls", "bash ls", "bash ls") }))).toBe(false);
  });

  test("absent field does not hit", () => {
    expect(regexMatches(count, stop({ tools: "bash gh pr checks\n".repeat(5) }))).toBe(false);
  });

  test("over-cap field is truncated to its first 20k characters without counting a truncated final line", () => {
    const filler = "z".repeat(19_995);
    const r = rule("on: stop\nmatch: count>=2:tools~^hit\ndo: inject");
    expect(regexMatches(r, stop({ tools: lines("hit", filler, "hit") }))).toBe(false);
    expect(regexMatches(r, stop({ tools: lines("hit", "hit", filler, "hit") }))).toBe(true);

    // Truncation cutting through "hitX" at INPUT_CAP (20,000) must not create a synthetic "hit" line.
    const exactCount = rule("on: stop\nmatch: count>=2:tools~^hit$\ndo: inject");
    const exactRepeat = rule("on: stop\nmatch: repeat>=2:tools~^hit$\ndo: inject");
    const cutLine = "hit\n" + "z".repeat(19_992) + "\nhitX";
    expect(cutLine.length).toBe(20_001);
    expect(regexMatches(exactCount, stop({ tools: cutLine }))).toBe(false);
    expect(regexMatches(exactRepeat, stop({ tools: cutLine }))).toBe(false);

    // Complete lines ending right at INPUT_CAP (next char is "\n") or before it are preserved.
    const boundaryLine = "hit\n" + "z".repeat(19_992) + "\nhit\nmore";
    expect(regexMatches(exactCount, stop({ tools: boundaryLine }))).toBe(true);
    expect(regexMatches(exactRepeat, stop({ tools: boundaryLine }))).toBe(true);
    expect(regexMatches(exactCount, stop({ tools: "a".repeat(20_005) }))).toBe(false);
  });

  test("learned stop rules with line matchers reject oversized fields (> INPUT_CAP)", () => {
    const learnedParsed = parseReflex(
      "---\non: stop\nmatch: count>=2:tools~^hit$\ndo: block\nonce: session\n---\nStop polling.\n<!-- reflex: learned 2026-12-01 · project=p · tool=stop · sig=poll -->\n",
      "/learned-stop-lines.md",
      "project",
    );
    if ("message" in learnedParsed) throw new Error(learnedParsed.message);
    expect(learnedParsed.learned).toBe(true);

    const oversized = "hit\nhit\n" + "z".repeat(20_000);
    expect(regexMatches(learnedParsed, stop({ tools: "hit\nhit" }))).toBe(true);
    expect(regexMatches(learnedParsed, stop({ tools: oversized }))).toBe(false);

    // Hand-written (non-learned) stop line matchers still match complete lines before INPUT_CAP.
    const manual = rule("on: stop\nmatch: count>=2:tools~^hit$\ndo: block\nonce: session");
    expect(regexMatches(manual, stop({ tools: oversized }))).toBe(true);
  });

  test("comma-AND composition", () => {
    const r = rule("on: stop\nmatch: tool_calls~^(?:[5-9]|[1-9]\\d+)$, count>=2:tools~^bash gh\ndo: inject");
    const tools = lines("bash gh a", "bash gh b");
    expect(regexMatches(r, stop({ tool_calls: "6", tools }))).toBe(true);
    expect(regexMatches(r, stop({ tool_calls: "2", tools }))).toBe(false);
    expect(regexMatches(r, stop({ tool_calls: "6", tools: "bash gh a" }))).toBe(false);
    const two = rule("on: stop\nmatch: count>=2:tools~^bash gh, repeat>=2:tools~^bash gh a$\ndo: inject");
    expect(regexMatches(two, stop({ tools: lines("bash gh a", "bash gh a") }))).toBe(true);
    expect(regexMatches(two, stop({ tools: lines("bash gh a", "bash gh b") }))).toBe(false);
  });

  test("pipe-OR composition", () => {
    const r = rule("on: stop\nmatch: count>=2:tools~^a$ | repeat>=2:tools~^b\ndo: inject");
    expect(regexMatches(r, stop({ tools: "a\na" }))).toBe(true);
    expect(regexMatches(r, stop({ tools: "b1\nb1" }))).toBe(true);
    expect(regexMatches(r, stop({ tools: "a\nb1\nb2" }))).toBe(false);
  });

  test("unless: composition", () => {
    const r = rule("on: stop\nmatch: count>=3:session_tools~^bash gh\nunless: repeat>=2:session_tools~^bash gh pr merge\ndo: inject");
    const poll = lines("bash gh a", "bash gh b", "bash gh c");
    expect(regexMatches(r, stop({ session_tools: poll }))).toBe(true);
    expect(regexMatches(r, stop({ session_tools: lines(poll, "bash gh pr merge 1", "bash gh pr merge 1") }))).toBe(false);
    const neg = rule("on: stop\nmatch: tools~gh\nunless: count>=3:tools~^bash gh\ndo: inject");
    expect(regexMatches(neg, stop({ tools: "bash gh a\nbash gh b" }))).toBe(true);
    expect(regexMatches(neg, stop({ tools: poll }))).toBe(false);
  });

  test("10k lines (20k chars) evaluate in well under 50 ms", () => {
    const field = Array.from({ length: 10_000 }, (_, i) => `b ${i % 7}`).join("\n").slice(0, 20_000);
    const r = rule("on: stop\nmatch: count>=1000:tools~^b [0-6]$\ndo: inject");
    const rep = rule("on: stop\nmatch: repeat>=1000:tools~^b [0-6]$\ndo: inject");
    const miss = rule("on: stop\nmatch: count>=1000:tools~^zzz\ndo: inject");
    const sig = stop({ tools: field });
    regexMatches(r, sig);
    const t0 = performance.now();
    regexMatches(r, sig);
    regexMatches(rep, sig);
    regexMatches(miss, sig);
    expect((performance.now() - t0) / 3).toBeLessThan(50);
  });
});

describe("line matchers: identity and load", () => {
  test("identity distinguishes mode, threshold, field and source", () => {
    const ids = [
      "count>=3:tools~x", "repeat>=3:tools~x", "count>=4:tools~x", "count>=3:session_tools~x", "count>=3:tools~y",
    ].map((m) => reflexIdentity(rule(`on: stop\nmatch: ${m}\ndo: inject`)));
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("loader round trip from a rule file", () => {
    const root = mkdtempSync(join(tmpdir(), "reflex-lines-"));
    try {
      const home = join(root, "home");
      mkdirSync(join(root, ".reflex"), { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(join(root, ".reflex", "ci-poll.md"), "---\non: stop\nmatch: count>=2:tools~^bash gh (pr|run) checks, repeat>=2:tools~^bash gh pr checks\ndo: inject\n---\nstop polling\n");
      writeFileSync(join(root, ".reflex", "bad.md"), "---\non: tool\nmatch: count>=2:tools~x\ndo: inject\n---\nbody\n");
      const out = loadReflexes({
        root, home, isTrusted: () => true,
        project: { key: projectKey(root, undefined), root, remote: undefined },
      });
      expect(out.errors.map((e) => e.path)).toEqual([join(root, ".reflex", "bad.md")]);
      const r = out.reflexes.find((x) => x.id === "ci-poll");
      if (!r) throw new Error("ci-poll not loaded");
      expect(r.match.kind).toBe("and");
      expect(regexMatches(r, stop({ tools: lines("bash gh pr checks 1", "bash gh pr checks 1") }))).toBe(true);
      expect(regexMatches(r, stop({ tools: lines("bash gh pr checks 1", "bash gh pr checks 2") }))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
