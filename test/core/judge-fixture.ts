import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { evaluate } from "../../src/core/evaluate.ts";
import { JudgeCache, resolveJudges, type Judge, type JudgeResolution } from "../../src/core/judge.ts";
import { parseReflex } from "../../src/core/parse.ts";
import { DEFAULT_CONFIG, type Config, type JudgeTrace, type Signal } from "../../src/types.ts";

interface PredictionCase {
  id: string;
  files: { path: string; content: string }[];
  signal: Signal;
  config: Partial<Config>;
  stub: { response?: unknown; latency_ms?: number; error?: boolean }[];
  repeat?: number;
  rotate?: boolean;
  cancel?: boolean;
  reservedBudget?: number;
  expect: {
    calls: number;
    matches: boolean[];
    statuses: JudgeTrace["status"][];
    budgetSpent: number;
    inject: string[];
    cached?: boolean[];
    block?: string;
    ask?: string;
  };
}

/** Both host conformance drivers use these exact captured/stub inputs; never a model service. */
export async function runPredictionCases(): Promise<number> {
  const lines = readFileSync(new URL("../../conformance/prediction.jsonl", import.meta.url), "utf8").trim().split(/\r?\n/);
  let count = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as PredictionCase;
    count++;
    const rules = row.files.map((file) => {
      const rule = parseReflex(file.content, file.path, "project");
      assert.ok("hash" in rule, `${row.id}: valid rule ${file.path}`);
      return rule;
    });
    const config = { ...DEFAULT_CONFIG, ...row.config };
    const deterministic = evaluate(rules.filter((rule) => rule.match.kind === "regex"), row.signal, config);
    const candidates = deterministic.block || deterministic.ask ? [] : rules;
    const reservedBudget = row.reservedBudget ?? deterministic.inject.reduce((sum, fire) => sum + fire.reflex.body.length, 0);
    const cache = new JudgeCache();
    let calls = 0;
    const judge: Judge = async () => {
      const stub = row.stub[calls++];
      assert.ok(stub, `${row.id}: unexpected judge request`);
      if (stub.latency_ms) await delay(stub.latency_ms);
      if (stub.error) throw new Error("Captured transport error");
      return stub.response;
    };
    let resolved: JudgeResolution | undefined;
    for (let i = 0; i < (row.repeat ?? 1); i++) {
      const controller = new AbortController();
      if (row.cancel) controller.abort();
      resolved = await resolveJudges(candidates, row.signal, config, { judge, cache, writer: "fixture",
        generation: row.rotate ? String(i) : "0", signal: controller.signal, reservedBudget });
    }
    assert.ok(resolved);
    const resolution = resolved;
    const verdict = evaluate(rules, row.signal, config, resolved);
    assert.equal(calls, row.expect.calls, `${row.id}: calls`);
    assert.deepEqual(rules.map((rule) => resolution.decisions.get(rule.hash) ?? false), row.expect.matches, `${row.id}: matches`);
    assert.deepEqual(resolved.judges.map((trace) => trace.status), row.expect.statuses, `${row.id}: statuses`);
    assert.equal(resolved.budgetSpent, row.expect.budgetSpent, `${row.id}: input budget`);
    assert.deepEqual(verdict.inject.map((fire) => fire.reflex.id), row.expect.inject, `${row.id}: inject`);
    assert.equal(verdict.block?.reflex.id, row.expect.block, `${row.id}: block`);
    assert.equal(verdict.ask?.reflex.id, row.expect.ask, `${row.id}: ask`);
    if (row.expect.cached) assert.deepEqual(resolved.judges.map((trace) => trace.cached), row.expect.cached, `${row.id}: cached`);
  }
  return count;
}
