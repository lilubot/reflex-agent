import { expect, test } from "bun:test";
import { evaluate } from "../../src/core/evaluate";
import { parseFlow } from "../../src/core/flow";
import { parseForecast, parseMatcher, parseReflex, parseWhen } from "../../src/core/parse";
import { identityDigest, identityOf } from "../../src/loop/learn/identity";
import { sha256 } from "../../src/core/project";
import { DEFAULT_CONFIG, type Reflex } from "../../src/types";
import { runPredictionParseCases } from "./prediction-parse-fixture";

const rule = (match: string, action = "inject", extra = ""): Reflex => {
 const parsed = parseReflex(`---\non: tool\nmatch: ${match}\ndo: ${action}\n${extra}---\nhint`, `${match}.md`, "project");
 if ("message" in parsed) throw new Error(parsed.message);
 return parsed;
};

test("prediction parser conformance", () => { expect(runPredictionParseCases()).toBeGreaterThan(0); });

test("predicate bounds, reserved prefix and duplicate fields", () => {
 for (const value of ["", " ", "a".repeat(301), "a\u0000b", "a\u2028b"]) expect(typeof parseMatcher(`llm:${JSON.stringify(value)}`)).toBe("string");
 expect(parseMatcher(`llm:${JSON.stringify("a".repeat(300))}`)).toMatchObject({ kind: "llm" });
 expect(parseMatcher("llm\\:literal")).toMatchObject({ kind: "regex", source: "llm\\:literal" });
 expect(typeof parseWhen('remote~llm:"failure"')).toBe("string");
 const duplicate = parseReflex('---\non: tool\nmatch: llm:"failure"\nmatch-regex: x\nmatch-regex: y\ndo: inject\n---\nhint', "r.md", "project");
 expect(duplicate).toMatchObject({ message: 'duplicate frontmatter key "match-regex"' });
});

test("flow predicates are rejected rather than widened", () => {
 const flow = parseFlow('---\nflow: 1\nstart: prompt llm:"repair"\n---\n## facts\nready: yes\n## repair\nwhen: ready=?\nact: command~fix\nok: text~ok => ready=yes\nfix\n## done\nwhen: ready=yes\nterminal: done', "repair.md", "pack");
 expect("message" in flow).toBe(true);
});

test("disabled judge leaves ordinary regex verdict bytes identical", () => {
 const regex = [rule("command~npm"), rule("command~bad", "block")];
 const llm = rule('llm:"A permissions failure"');
 for (const command of ["npm i", "bad", "other"]) {
  const signal = { event: "tool" as const, fields: { command } };
  const baseline = JSON.stringify(evaluate(regex, signal, DEFAULT_CONFIG));
  expect(JSON.stringify(evaluate([...regex, llm], signal, DEFAULT_CONFIG))).toBe(baseline);
  expect(JSON.stringify(evaluate(regex, signal, DEFAULT_CONFIG, { decisions: new Map(), budgetSpent: 0 }))).toBe(baseline);
 }
});

test("resolved booleans and forecast decisions cannot bypass prefilters or guards", () => {
 const llm = rule('llm:"A permissions failure"', "inject", "match-regex: command~denied\n");
 const signal = { event: "tool" as const, fields: { command: "denied" } };
 expect(evaluate([llm], signal, DEFAULT_CONFIG).fired).toEqual([]);
 expect(evaluate([llm], signal, DEFAULT_CONFIG, { decisions: new Map([[llm.hash, true]]) }).inject).toHaveLength(1);
 expect(evaluate([llm], { ...signal, fields: { command: "ok" } }, DEFAULT_CONFIG, { decisions: new Map([[llm.hash, true]]) }).fired).toEqual([]);
 const gate = rule("command~denied", "inject", 'forecast: {"flow":"pack/recovery","step":"repair","min_samples":1,"failure_cost_usd":1,"min_value_usd":0}\n');
 expect(evaluate([gate], signal, DEFAULT_CONFIG).fired).toEqual([]);
 expect(evaluate([gate], signal, DEFAULT_CONFIG, { forecastDecisions: new Map([[gate.hash, true]]) }).inject).toHaveLength(1);
 const block = rule("command~denied", "block");
 expect(evaluate([llm, block], signal, DEFAULT_CONFIG, { decisions: new Map([[llm.hash, true]]) }).block?.reflex).toBe(block);
});

test("input charge shares body budget and regex bodies reserve first", () => {
 const llm = rule('llm:"failure"');
 const regex = rule("command~x");
 const signal = { event: "tool" as const, fields: { command: "x" } };
 const verdict = evaluate([llm, regex], signal, { ...DEFAULT_CONFIG, injectBudget: 10 }, { decisions: new Map([[llm.hash, true]]), budgetSpent: 4 });
 expect(verdict.inject.map((f) => f.reflex)).toEqual([regex]);
});

test("predicate identities distinguish kind, prefilter and predicate without changing regex tombstones", () => {
 const regex = rule("command~x");
 expect(identityDigest(regex)).toBe(sha256(identityOf("tool", "command", "x", "hint")).slice(0, 16));
 const plain = rule('llm:"x"');
 const filtered = rule('llm:"x"', "inject", "match-regex: command~x\n");
 expect(new Set([identityDigest(regex), identityDigest(plain), identityDigest(filtered), identityDigest(rule('llm:"y"'))]).size).toBe(4);
});

test("forecast JSON rejects duplicate and escaped-duplicate keys", () => {
 const rest = '"step":"repair","min_samples":1,"failure_cost_usd":1,"min_value_usd":0';
 expect(typeof parseForecast(`{"flow":"pack/recovery","flow":"pack/other",${rest}}`)).toBe("string");
 expect(typeof parseForecast(`{"flow":"pack/recovery","fl\\u006fw":"pack/other",${rest}}`)).toBe("string");
});
