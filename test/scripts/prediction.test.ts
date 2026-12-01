import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headroom } from "../../scripts/headroom.ts";
import { offlineJudgeOptions } from "../../scripts/judge-options.ts";
import { canonicalJudgeSignal } from "../../src/core/judge.ts";
import { parseReflex } from "../../src/core/parse.ts";
import { DEFAULT_CONFIG } from "../../src/types.ts";
import type { LogRow, Reflex, Signal } from "../../src/types.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "reflex-prediction-replay-")); dirs.push(dir); return dir; };
const rule = (event = "result"): Reflex => {
 const parsed = parseReflex(`---\non: ${event}\nmatch: llm:"A real failure"\ndo: inject\nstate: shadow\n---\nCheck permissions.\n`, "hint.md", "user");
 if ("message" in parsed) throw new Error(parsed.message);
 return parsed;
};
const result = (text = "denied"): LogRow => ({ ts: 1, kind: "result", tool: "bash", error: true, text, call: "a", session: "s" });

test("no explicit judge means unscorable, never retire", async () => {
 expect((await headroom([result()], [rule()]))[0]?.verdict).toBe("unscorable");
});

test("captured files use identical canonical hashes, record digest/model and reject conflicts", async () => {
 const reflex = rule();
 const signal: Signal = { event: "result", fields: { tool: "bash", text: "denied", error: "1" } };
 const decision = { rule_hash: reflex.hash, signal_hash: canonicalJudgeSignal(signal).hash, match: true, model: "local/test", cost_usd: 0.001 };
 const path = join(temp(), "decisions.jsonl");
 const text = `${JSON.stringify(decision)}\n`;
 writeFileSync(path, text);
 const options = offlineJudgeOptions(["--judge", path]);
 expect(options.metadata).toEqual({ models: ["local/test"], decision_file_sha256: createHash("sha256").update(text).digest("hex") });
 expect((await headroom([result()], [reflex], options))[0]).toMatchObject({ sessions: 1, verdict: "skip" });
 expect((await headroom([result("different")], [reflex], options))[0]?.verdict).toBe("unscorable");
 writeFileSync(path, `${text}${JSON.stringify({ ...decision, match: false })}\n`);
 expect(() => offlineJudgeOptions(["--judge", path])).toThrow();
});

test("clipped/missing log fields are unscorable before any local request", async () => {
 let calls = 0;
 const options = { judge: async () => { calls++; return { match: true, model: "local/test" }; }, config: { ...DEFAULT_CONFIG, llmJudgeModel: "local/test" } };
 expect((await headroom([{ ...result(), truncated: { text: { originalLength: 400, omittedChars: 100 } } }], [rule()], options))[0]?.verdict).toBe("unscorable");
 expect((await headroom([result("x".repeat(300))], [rule()], options))[0]?.verdict).toBe("unscorable");
 expect(calls).toBe(0);
});

test("local judge options validate consent and loopback identity without making a request", () => {
 expect(() => offlineJudgeOptions(["--judge-model", "local/test"])).toThrow();
 expect(() => offlineJudgeOptions(["--judge-local", "http://127.0.0.1:12345"])).toThrow();
 for (const url of ["http://localhost:12345", "https://127.0.0.1:12345", "http://example.com:12345", "http://127.0.0.1:12345?secret=x"]) {
  expect(() => offlineJudgeOptions(["--judge-local", url, "--judge-model", "local/test"])).toThrow();
 }
 expect(offlineJudgeOptions(["--judge-local", "http://127.0.0.1:12345/judge", "--judge-model", "local/test"]).metadata).toEqual({ models: ["local/test"] });
});
