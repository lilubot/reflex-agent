import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook, JUDGE_TYPE, judgeEpoch, pausedFlag } from "../../src/claude-code/hook.ts";
import { journalPath, readJournal } from "../../src/claude-code/journal.ts";
import { canonicalJudgeSignal, parseCapturedJudge } from "../../src/core/judge.ts";
import type { Judge } from "../../src/core/judge.ts";
import { parseReflex } from "../../src/core/parse.ts";
import { resolveSignal } from "../../src/runtime/index.ts";
import { DEFAULT_CONFIG } from "../../src/types.ts";
import type { LogRow } from "../../src/types.ts";
import { FORECAST_FLOW, forecastFlow } from "../core/forecast-fixture.ts";

let home = "";
let root = "";
const config = { ...DEFAULT_CONFIG, llmJudgeEnabled: true, llmJudgeLocalUrl: "http://127.0.0.1:12345/judge", llmJudgeModel: "local/test", injectBudget: 20_000 };
beforeEach(() => {
 home = mkdtempSync(join(tmpdir(), "reflex-cc-judge-home-"));
 root = mkdtempSync(join(tmpdir(), "reflex-cc-judge-root-"));
 writeFileSync(join(home, "config.json"), JSON.stringify(config));
});
afterEach(() => {
 rmSync(home, { recursive: true, force: true });
 rmSync(root, { recursive: true, force: true });
});
const logs = (): LogRow[] => readdirSync(join(home, "log")).flatMap((file) => readFileSync(join(home, "log", file), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LogRow));
const invoke = (event: string, input: Record<string, unknown>, judge: Judge, signal?: AbortSignal) => runHook(event, JSON.stringify({ session_id: "s", cwd: root, ...input }), { home, git: () => undefined, judge, signal });
const rule = (event: string, action = "inject") => {
 const content = `---\non: ${event}\nmatch: llm:"A real failure"\ndo: ${action}\n---\nCheck permissions.\n`;
 writeFileSync(join(home, "hint.md"), content);
 const parsed = parseReflex(content, "hint.md", "user");
 if ("message" in parsed) throw new Error(parsed.message);
 return parsed;
};

test.each([
 ["prompt", "UserPromptSubmit", { prompt: "permission denied" }],
 ["tool", "PreToolUse", { tool_name: "Bash", tool_input: { command: "repair" }, tool_use_id: "a" }],
 ["result", "PostToolUseFailure", { tool_name: "Bash", error: "permission denied", tool_use_id: "a" }],
 ["stop", "Stop", { last_assistant_message: "permission denied" }],
] as const)("%s appends one resolved semantic row before its fire", async (event, hook, input) => {
 rule(event);
 let calls = 0;
 await invoke(hook, input, async () => { calls++; return { match: true, model: "local/test", tokens_in: 3, tokens_out: 1, cost_usd: 0.001 }; });
 const rows = logs();
 expect(calls).toBe(1);
 expect(rows.filter((row) => row.kind === event)).toHaveLength(1);
 expect(rows.find((row) => row.kind === event)).toMatchObject({ judges: [{ status: "true", model: "local/test", cached: false }] });
 expect(rows.findIndex((row) => row.kind === event)).toBeLessThan(rows.findIndex((row) => row.kind === "fired"));
});

test("journal rebuild reuses only current writer/config generation, without signal text or usage", async () => {
 const reflex = rule("prompt");
 let calls = 0;
 const judge: Judge = async (request) => { calls++; return { match: true, model: request.model, cost_usd: 0.001 }; };
 await invoke("UserPromptSubmit", { prompt: "permission denied" }, judge);
 await invoke("UserPromptSubmit", { prompt: "permission denied" }, judge);
 expect(calls).toBe(1);
 const decisions = readJournal(journalPath(home, "s")).filter((entry) => entry.customType === JUDGE_TYPE);
 expect(decisions).toHaveLength(1);
 expect(Object.keys(decisions[0]!.data as object).sort()).toEqual(["writer", "generation", "hash", "signal_hash", "match", "model"].sort());
 expect(JSON.stringify(decisions)).not.toContain("permission denied");
 expect(logs().filter((row) => row.kind === "prompt").at(-1)).toMatchObject({ judges: [{ cached: true, elapsed_ms: 0 }] });
 writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, llmJudgeModel: "local/next" }));
 await invoke("UserPromptSubmit", { prompt: "permission denied" }, judge);
 expect(calls).toBe(2);
 const signal = { event: "prompt" as const, fields: { text: "permission denied" } };
 const captured = parseCapturedJudge(JSON.stringify({ rule_hash: reflex.hash, signal_hash: canonicalJudgeSignal(signal).hash, match: true, model: "local/test" }));
 expect((await resolveSignal([reflex], signal, config, { judge: captured.judge, offline: true })).verdict.inject.map((fire) => fire.reflex.body)).toEqual(["Check permissions."]);
});

test("pause/resume epoch prevents revival even when no hook ran while paused", async () => {
 rule("prompt");
 let calls = 0;
 const judge: Judge = async () => { calls++; return { match: true, model: "local/test" }; };
 await invoke("UserPromptSubmit", { prompt: "same" }, judge);
 mkdirSync(join(home, "claude-code"), { recursive: true });
 writeFileSync(pausedFlag(home), "");
 writeFileSync(judgeEpoch(home), "paused-generation");
 rmSync(pausedFlag(home));
 writeFileSync(judgeEpoch(home), "resumed-generation");
 await invoke("UserPromptSubmit", { prompt: "same" }, judge);
 expect(calls).toBe(2);
});

test("opted-in guards fail open on timeout, false and invalid responses", async () => {
 rule("tool", "block");
 writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, llmJudgeAllowBlocks: true, llmJudgeTimeoutMs: 1 }));
 for (const response of [{ match: false }, { match: "true" }]) {
  const output = await invoke("PreToolUse", { tool_name: "Bash", tool_input: { command: "repair" } }, async () => response);
  expect(output).toBeUndefined();
 }
 const pending = Promise.withResolvers<unknown>();
 expect(await invoke("PreToolUse", { tool_name: "Bash", tool_input: { command: "other" } }, async () => pending.promise)).toBeUndefined();
 pending.resolve({ match: true, model: "local/test" });
 expect(logs().filter((row) => row.kind === "fired")).toEqual([]);
 expect(logs().filter((row) => row.kind === "tool").at(-1)).toMatchObject({ judges: [{ status: "timeout" }] });
});

test("cancellation discards a late response and writes no fire", async () => {
 rule("prompt");
 const started = Promise.withResolvers<void>();
 const answer = Promise.withResolvers<unknown>();
 const controller = new AbortController();
 const output = invoke("UserPromptSubmit", { prompt: "same" }, async () => { started.resolve(); return answer.promise; }, controller.signal);
 await started.promise;
 controller.abort();
 answer.resolve({ match: true, model: "local/test" });
 expect(await output).toBeUndefined();
 expect(logs().filter((row) => row.kind === "fired")).toEqual([]);
});

test("forecast-only gates use active complete facts and never call the judge", async () => {
 mkdirSync(join(home, "packs", "p"), { recursive: true });
 writeFileSync(join(home, "packs", "p", "recovery.md"), FORECAST_FLOW);
 const path = join(home, "forecast.json");
 writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, forecastFile: path }));
 writeFileSync(join(home, "hint.md"), '---\non: tool\nmatch: command~repair\ndo: inject\nforecast: {"flow":"pack/recovery","step":"repair","min_samples":2,"failure_cost_usd":1,"min_value_usd":0.5}\n---\nForecast hint.\n');
 writeFileSync(path, JSON.stringify({ schema: "reflex.forecast", version: 1, corpus_hash: "a".repeat(64), rows: [{ flow_hash: forecastFlow().hash, step: "repair", facts: { stage: "?" }, n: 2, failed: 2, failure_rate: 1, cost_n: 2, median_cost_usd: 0.2, elapsed_n: 0, median_elapsed_ms: null }] }));
 let calls = 0;
 const judge: Judge = async () => { calls++; throw new Error("forecast must not call a model"); };
 await invoke("UserPromptSubmit", { prompt: "go" }, judge);
 expect(await invoke("PreToolUse", { tool_name: "Bash", tool_input: { command: "repair" }, tool_use_id: "a" }, judge)).toMatchObject({ hookSpecificOutput: { additionalContext: "Forecast hint." } });
 expect(logs().find((row) => row.kind === "tool")).toMatchObject({ forecast_checks: [{ status: "pass", expected_value_usd: 0.8 }] });
 writeFileSync(path, "{invalid");
 await invoke("PostToolBatch", {}, judge);
 expect(await invoke("PreToolUse", { tool_name: "Bash", tool_input: { command: "repair" }, tool_use_id: "b" }, judge)).toBeUndefined();
 expect(logs().filter((row) => row.kind === "tool").at(-1)).toMatchObject({ forecast_checks: [{ status: "unavailable" }] });
 expect(calls).toBe(0);
});

test("enabled incomplete judge configuration emits a local unavailable diagnostic", async () => {
 writeFileSync(join(home, "config.json"), JSON.stringify({ llmJudgeEnabled: true }));
 const output = await invoke("SessionStart", {}, async () => { throw new Error("not configured"); });
 expect(output?.systemMessage).toContain("local judge unavailable");
});
