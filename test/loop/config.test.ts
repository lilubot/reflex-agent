import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/loop";
import { DEFAULT_CONFIG } from "../../src/types";

const tmpDirs: string[] = [];
const home = (): string => { const h = mkdtempSync(join(tmpdir(), "reflex-cfg-")); tmpDirs.push(h); return h; };
afterEach(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); tmpDirs.length = 0; });


describe("loadConfig", () => {
  test("missing file → defaults", () => {
    expect(loadConfig(home())).toEqual(DEFAULT_CONFIG);
  });

  test("invalid JSON → defaults", () => {
    const h = home();
    writeFileSync(join(h, "config.json"), "{oops");
    expect(loadConfig(h)).toEqual(DEFAULT_CONFIG);
  });

  test("partial merge over defaults", () => {
    const h = home();
    writeFileSync(join(h, "config.json"), JSON.stringify({ promoteAfter: 5, autonomy: "review" }));
    const cfg = loadConfig(h);
    expect(cfg.promoteAfter).toBe(5);
    expect(cfg.autonomy).toBe("review");
    expect(cfg.injectBudget).toBe(DEFAULT_CONFIG.injectBudget);
  });

  test("unknown keys ignored — result shape equals DEFAULT_CONFIG keys", () => {
    const h = home();
    writeFileSync(join(h, "config.json"), JSON.stringify({ bogus: 1, autonomy: "auto", nested: { deep: true } }));
    const cfg = loadConfig(h);
    expect(Object.keys(cfg).sort()).toEqual(Object.keys(DEFAULT_CONFIG).sort());
    expect(cfg.autonomy).toBe("auto");
  });

  test("wrong types fall back per-key", () => {
    const h = home();
    writeFileSync(
      join(h, "config.json"),
      JSON.stringify({ autonomy: "sometimes", promoteAfter: "3", injectBudget: null, pruneAfterDays: -Infinity, demoteOverrideRatio: true }),
    );
    const cfg = loadConfig(h);
    expect(cfg.autonomy).toBe(DEFAULT_CONFIG.autonomy);
    expect(cfg.promoteAfter).toBe(DEFAULT_CONFIG.promoteAfter);
    expect(cfg.injectBudget).toBe(DEFAULT_CONFIG.injectBudget);
    expect(cfg.pruneAfterDays).toBe(DEFAULT_CONFIG.pruneAfterDays);
    expect(cfg.demoteOverrideRatio).toBe(DEFAULT_CONFIG.demoteOverrideRatio);
  });

  test("learnedInRepo flag parses as boolean; wrong type falls back", () => {
    const h = home();
    writeFileSync(join(h, "config.json"), JSON.stringify({ learnedInRepo: true }));
    expect(loadConfig(h).learnedInRepo).toBe(true);
    const h2 = home();
    writeFileSync(join(h2, "config.json"), JSON.stringify({ learnedInRepo: "yes" }));
    expect(loadConfig(h2).learnedInRepo).toBe(DEFAULT_CONFIG.learnedInRepo);
  });
});

describe("learnedWrites (audit S5 / D2)", () => {
  test("missing and invalid values fall back to review; auto is accepted", () => {
    expect(loadConfig(home()).learnedWrites).toBe("review");
    const h = home();
    writeFileSync(join(h, "config.json"), JSON.stringify({ learnedWrites: "always" }));
    expect(loadConfig(h).learnedWrites).toBe("review");
    const h2 = home();
    writeFileSync(join(h2, "config.json"), JSON.stringify({ learnedWrites: "auto" }));
    expect(loadConfig(h2).learnedWrites).toBe("auto");
  });
});

describe("outcomeMinSamples", () => {
  test("only integers ≥ 1 are accepted; 0, negatives and fractions keep the default", () => {
    for (const [raw, want] of [[3, 3], [0, DEFAULT_CONFIG.outcomeMinSamples], [-2, DEFAULT_CONFIG.outcomeMinSamples], [2.5, DEFAULT_CONFIG.outcomeMinSamples]] as const) {
      const h = home();
      writeFileSync(join(h, "config.json"), JSON.stringify({ outcomeMinSamples: raw }));
      expect(loadConfig(h).outcomeMinSamples).toBe(want);
    }
  });
});

describe("numeric ranges (full-remediation A5)", () => {
  const cases: [key: "injectBudget" | "maxActive" | "promoteAfter" | "pruneAfterDays", ok: number][] = [
    ["injectBudget", 800], ["maxActive", 7], ["promoteAfter", 2], ["pruneAfterDays", 14],
  ];
  for (const [key, ok] of cases) {
    test(`${key}: integers ≥ 1 load; zero, negatives and fractions keep the default`, () => {
      for (const [raw, want] of [[ok, ok], [1, 1], [0, DEFAULT_CONFIG[key]], [-3, DEFAULT_CONFIG[key]], [1.5, DEFAULT_CONFIG[key]]] as const) {
        const h = home();
        writeFileSync(join(h, "config.json"), JSON.stringify({ [key]: raw }));
        expect(loadConfig(h)[key]).toBe(want);
      }
    });
  }

  test("demoteOverrideRatio: only values in [0, 1] load", () => {
    for (const [raw, want] of [[0, 0], [0.25, 0.25], [1, 1], [-0.1, DEFAULT_CONFIG.demoteOverrideRatio], [1.5, DEFAULT_CONFIG.demoteOverrideRatio]] as const) {
      const h = home();
      writeFileSync(join(h, "config.json"), JSON.stringify({ demoteOverrideRatio: raw }));
      expect(loadConfig(h).demoteOverrideRatio).toBe(want);
    }
  });
});

describe("prediction home-only config", () => {
 test("local URL/model, deadline and forecast path validate independently", () => {
  const h = home();
  const forecastFile = join(h, "forecast.json");
  writeFileSync(join(h, "config.json"), JSON.stringify({ llmJudgeEnabled: true,
   llmJudgeLocalUrl: "http://127.0.0.1:8080/judge", llmJudgeModel: "local/model",
   llmJudgeTimeoutMs: 1000, llmJudgeAllowBlocks: true, forecastFile }));
  expect(loadConfig(h)).toMatchObject({ llmJudgeEnabled: true, llmJudgeLocalUrl: "http://127.0.0.1:8080/judge",
   llmJudgeModel: "local/model", llmJudgeTimeoutMs: 1000, llmJudgeAllowBlocks: true, forecastFile });
  for (const url of ["http://localhost:8080", "http://example.com:8080", "http://127.1:8080", "http://127.0.0.1", "http://127.0.0.1:8080/?key=x"]) {
   writeFileSync(join(h, "config.json"), JSON.stringify({ llmJudgeEnabled: true, llmJudgeLocalUrl: url, llmJudgeTimeoutMs: 1 }));
   expect(loadConfig(h)).toMatchObject({ llmJudgeEnabled: true, llmJudgeLocalUrl: "", llmJudgeTimeoutMs: 1 });
  }
  for (const timeout of [0, 1001, 1.5, "250"]) {
   writeFileSync(join(h, "config.json"), JSON.stringify({ llmJudgeTimeoutMs: timeout,
    llmJudgeModel: "invalid model", llmJudgeAllowBlocks: "true", forecastFile: "relative.json" }));
   expect(loadConfig(h)).toMatchObject({ llmJudgeTimeoutMs: 250, llmJudgeModel: "", llmJudgeAllowBlocks: false, forecastFile: "" });
  }
 });
});

describe("sessionBoundPatterns config validation", () => {
 test("valid patterns load; invalid types, malformed regex, empty-matching, >300 chars, and field~ prefixes are rejected", () => {
  const h = home();
  writeFileSync(join(h, "config.json"), JSON.stringify({
   sessionBoundPatterns: [
    "\\b(?:acme\\s+orch|orca\\s+orchestration)\\b",
    "",
    "   ",
    "a*",
    "(?:)",
    "[unclosed",
    "command~^acme",
    "x".repeat(301),
    123,
    null,
    "\\bcustom-session-verb\\b",
   ],
  }));
  expect(loadConfig(h).sessionBoundPatterns).toEqual([
   "\\b(?:acme\\s+orch|orca\\s+orchestration)\\b",
   "\\bcustom-session-verb\\b",
  ]);
 });

 test("non-array sessionBoundPatterns falls back to [] and caps at 64 valid patterns", () => {
  const h = home();
  writeFileSync(join(h, "config.json"), JSON.stringify({ sessionBoundPatterns: "acme orch" }));
  expect(loadConfig(h).sessionBoundPatterns).toEqual([]);

  const many = Array.from({ length: 80 }, (_, i) => `\\bverb_${i}\\b`);
  writeFileSync(join(h, "config.json"), JSON.stringify({ sessionBoundPatterns: many }));
  expect(loadConfig(h).sessionBoundPatterns).toHaveLength(64);
  expect(loadConfig(h).sessionBoundPatterns[0]).toBe("\\bverb_0\\b");
  expect(loadConfig(h).sessionBoundPatterns[63]).toBe("\\bverb_63\\b");
 });

 test("nested-quantifier and overlapping-alternation ReDoS patterns are rejected while valid patterns remain accepted", () => {
  const h = home();
  writeFileSync(join(h, "config.json"), JSON.stringify({
   sessionBoundPatterns: [
    "(a+)+$",
    "(a*)*",
    "x(a*)*$",
    "(a+)*",
    "(a{1,5})+",
    "(a|aa)+",
    "(a|a?)+",
    "([a-z]+)+",
    "(a?a?)+$",
    "((a|aa)a)+",
    "(?:orca|acme)\\s+orch",
    "(?:--?[a-z]+)",
    "(?:--from|--thread)+",
   ],
  }));
  expect(loadConfig(h).sessionBoundPatterns).toEqual([
   "(?:orca|acme)\\s+orch",
   "(?:--?[a-z]+)",
   "(?:--from|--thread)+",
  ]);
 });

 test("Thompson NFA + G^2 gate rejects Iter 2 EDA/IDA ReDoS patterns, lookarounds, backreferences, and state-cap overflows while preserving valid CLI patterns", () => {
  const h = home();
  const badPatterns = [
   // Iter 1 & 2 EDA (optional/variable prefix inside loop, nested quantifiers, nullable loops)
   "(a+)+$",
   "(a?a)+$",
   "(?:a?a)+$",
   "(?:\\w?\\w)+$",
   "(a?b?a)+$",
   "((?:a|b)?a)+$",
   "([a-z]?[a-z])+$",
   "(a{0,2}a)+$",
   "(?:a|)+",
   "(?:|a)+",
   // Iter 2 IDA (sequential overlapping unbounded repeats)
   "a+a+a+a+a+a+a+a+a+a+$",
   "\\w+\\w+\\w+\\w+\\w+\\w+\\w+\\w+$",
   "(?:a)+(?:a)+(?:a)+(?:a)+(?:a)+(?:a)+(?:a)+(?:a)+$",
   ".*.*.*.*.*.*.*.*.*.*!$",
   // Unsupported non-regular / modifier / possessive / state-budget overflow patterns
   "(?=a)b",
   "(?!a)b",
   "(?<=a)b",
   "(?<!a)b",
   "(a)\\1",
   "(?<g>a)\\k<g>",
   "(?i:a)",
   "a++",
   "a{1000}",
   "(a{10,20}){10,20}",
  ];
  const validCliPatterns = [
   "\\b(?:acme\\s+orch|orca\\s+orchestration)\\b",
   "--from\\s+\\S+",
   "(?:orca|acme)\\s+orch",
   "(?:--?[a-z]+)",
   "(?:--from|--thread)+",
   "\\b(?:term_|thr_|task_|ctx_|run_)[0-9a-f-]{4,}",
   "[(a+)+]",
   "\\(a+\\)+",
   "(?:\\w+|\\d+)",
  ];
  writeFileSync(join(h, "config.json"), JSON.stringify({
   sessionBoundPatterns: [...badPatterns, ...validCliPatterns],
  }));
  expect(loadConfig(h).sessionBoundPatterns).toEqual(validCliPatterns);
 });
});
