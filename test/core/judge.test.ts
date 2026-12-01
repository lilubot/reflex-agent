import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage, RequestOptions, request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalJudgeSignal, createLocalJudge, JudgeCache, parseCapturedJudge, resolveJudges,
  validJudgeModel, validJudgeUrl, type Judge, type JudgeRequest } from "../../src/core/judge.ts";
import { parseReflex } from "../../src/core/parse.ts";
import { resolveSignal } from "../../src/runtime/resolve.ts";
import { DEFAULT_CONFIG, type Config, type Reflex, type Signal } from "../../src/types.ts";
import { runPredictionCases } from "./judge-fixture.ts";

const signal: Signal = { event: "result", fields: { text: "failed" } };
const config: Config = { ...DEFAULT_CONFIG, llmJudgeEnabled: true, llmJudgeLocalUrl: "http://127.0.0.1:8080/judge",
  llmJudgeModel: "local/test", injectBudget: 100_000 };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function rule(id = "r", over: Partial<Reflex> = {}): Reflex {
  return { id, path: `${id}.md`, scope: "project", hash: hash(id), on: "result", do: "inject", state: "active",
    once: "turn", when: [], body: "Retry", match: { kind: "llm", predicate: "A failure occurred." }, ...over };
}
function fakeHttp(status: number, chunks: string[]) {
  let calls = 0;
  let received: JudgeRequest | undefined;
  let requestOptions: RequestOptions | undefined;
  let destroyed = false;
  const transport = ((url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    calls++;
    expect(url.href).toBe(config.llmJudgeLocalUrl);
    requestOptions = options;
    const req = new EventEmitter() as ClientRequest;
    req.destroy = () => { destroyed = true; return req; };
    req.end = ((body: string) => {
      received = JSON.parse(body) as JudgeRequest;
      queueMicrotask(() => {
        const res = new EventEmitter() as IncomingMessage;
        res.statusCode = status;
        res.headers = status === 302 ? { location: "http://127.0.0.1:1/never" } : {};
        res.destroy = () => { destroyed = true; return res; };
        callback(res);
        for (const chunk of chunks) {
          if (destroyed) return;
          res.emit("data", Buffer.from(chunk));
        }
        if (!destroyed) res.emit("end");
      });
      return req;
    }) as ClientRequest["end"];
    return req;
  }) as typeof request;
  return { transport, get calls() { return calls; }, get received() { return received; },
    get options() { return requestOptions; }, get destroyed() { return destroyed; } };
}

describe("local/captured judge resolution", () => {
  test("shared prediction conformance", runPredictionCases);

  test("URL validation rejects every nonliteral or ambiguous authority", () => {
    for (const url of ["http://127.0.0.1:80", "http://127.0.0.1:8080/a%20b", "http://[::1]:9999/judge"]) {
      expect(validJudgeUrl(url)).toBe(true);
    }
    for (const url of ["http://localhost:80", "https://127.0.0.1:80", "http://127.0.0.1", "http://127.0.0.2:80",
      "http://127.1:80", "http://2130706433:80", "http://0177.0.0.1:80", "http://0x7f000001:80", "http://%31%32%37.0.0.1:80",
      "http://[0:0:0:0:0:0:0:1]:80", "http://[::ffff:127.0.0.1]:80", "http://user@127.0.0.1:80", "http://127.0.0.1:80?",
      "http://127.0.0.1:80/#", "http://127.0.0.1:0", "http://127.0.0.1:65536", " http://127.0.0.1:80", "http://127.0.0.1:80\\evil"]) {
      expect(validJudgeUrl(url)).toBe(false);
      expect(() => createLocalJudge(url)).toThrow();
    }
    expect(validJudgeModel("local/test-v1")).toBe(true);
    expect(validJudgeModel("local model")).toBe(false);
    expect(validJudgeModel("ghp_" + "a".repeat(36))).toBe(false);
  });

  test("canonical input allowlists, sorts, scrubs then caps and hashes", () => {
    const safe = canonicalJudgeSignal({ event: "tool", fields: { tool: "bash", path: undefined,
      command: "AUTH_TOKEN=private-value echo ok", content: "x".repeat(20_001), text: "not a tool field", extra: "never transmit" } });
    expect(Object.keys(safe.signal.fields)).toEqual(["command", "content", "tool"]);
    expect(safe.signal.fields.command).toBe("AUTH_TOKEN=[redacted] echo ok");
    expect(safe.signal.fields.content).toHaveLength(20_000);
    expect(safe.canonical).not.toContain("private-value");
    expect(safe.canonical).not.toContain("never transmit");
    expect(safe.hash).toBe(hash(safe.canonical));
    expect(canonicalJudgeSignal({ event: "tool", fields: { content: "x".repeat(20_001),
      command: "AUTH_TOKEN=private-value echo ok", tool: "bash" } }).hash).toBe(safe.hash);
    expect(canonicalJudgeSignal({ event: "result", fields: { text: "failed" } }).hash).not.toBe(safe.hash);
  });

  test("HTTP protocol transmits separate predicate and signal with validated usage", async () => {
    const http = fakeHttp(200, [JSON.stringify({ match: true, model: "local/test", tokens_in: 0, tokens_out: 1, cost_usd: 0.002 })]);
    const judge = createLocalJudge(config.llmJudgeLocalUrl, http.transport);
    const result = await resolveJudges([rule()], signal, config, { judge });
    expect(result.decisions.get(rule().hash)).toBe(true);
    expect(result.judges[0]).toMatchObject({ status: "true", model: "local/test", tokens_in: 0, cost_usd: 0.002 });
    expect(http.received).toEqual({ version: 1, model: "local/test", predicate: "A failure occurred.", rule_hash: rule().hash,
      signal_hash: canonicalJudgeSignal(signal).hash, signal: { event: "result", fields: { text: "failed" } } });
    expect(http.options).toMatchObject({ method: "POST", agent: false, headers: { "content-type": "application/json" } });
    expect(http.options?.signal).toBeInstanceOf(AbortSignal);
    expect(http.calls).toBe(1);
  });

  test("HTTP redirects and oversized, non-JSON, duplicate or extra-field responses fail open", async () => {
    for (const mode of ["redirect", "oversized", "json", "duplicate", "extra"]) {
      const chunks = mode === "oversized" ? [" ".repeat(4096), " ".repeat(4096), '{"match":true}'] :
        mode === "extra" ? ['{"match":true,"text":"not injectable"}'] :
        mode === "duplicate" ? ['{"match":false,"match":true}'] : ["not JSON"];
      const http = fakeHttp(mode === "redirect" ? 302 : 200, chunks);
      const judge = createLocalJudge(config.llmJudgeLocalUrl, http.transport);
      const result = await resolveJudges([rule()], signal, config, { judge });
      expect(result.judges[0]?.status).toBe("error");
      expect(result.decisions.get(rule().hash)).toBe(false);
      expect(http.calls).toBe(1);
      if (mode === "redirect" || mode === "oversized") expect(http.destroyed).toBe(true);
    }
    const body = '{"match":true}';
    const boundary = fakeHttp(200, [" ".repeat(8192 - body.length), body]);
    const result = await resolveJudges([rule()], signal, config, { judge: createLocalJudge(config.llmJudgeLocalUrl, boundary.transport) });
    expect(result.decisions.get(rule().hash)).toBe(true);
    expect(boundary.destroyed).toBe(false);
  });

  test("invalid response usage and model are never cached", async () => {
    const answers: unknown[] = [{ match: 1 }, { match: true, model: "other/model" }, { match: true, tokens_in: -1 },
      { match: true, tokens_out: 1.5 }, { match: true, tokens_in: Number.MAX_SAFE_INTEGER + 1 },
      { match: true, cost_usd: Infinity }, { match: true, tokens_in: "1" }, { match: true, model: null },
      { match: true, tokens_out: undefined }, { match: false, reason: "extra" }, []];
    for (const answer of answers) {
      const cache = new JudgeCache();
      const result = await resolveJudges([rule()], signal, config, { cache, judge: async () => answer });
      expect(result.judges[0]?.status).toBe("error");
      expect(cache.entries()).toHaveLength(0);
      expect(result.budgetSpent).toBe(64);
    }
  });

  test("cache hits charge identical input/body and omit original request usage", async () => {
    let calls = 0;
    const cache = new JudgeCache();
    const judge: Judge = async () => { calls++; return { match: true, tokens_in: 9, cost_usd: 0.1 }; };
    const first = await resolveJudges([rule()], signal, config, { cache, judge, writer: "w", generation: "g" });
    const second = await resolveJudges([rule()], signal, config, { cache, judge, writer: "w", generation: "g" });
    expect(calls).toBe(1);
    expect(second.budgetSpent).toBe(first.budgetSpent);
    expect(second.totalBudgetSpent).toBe(first.totalBudgetSpent);
    expect(second.judges[0]).toMatchObject({ status: "true", cached: true, elapsed_ms: 0 });
    expect(second.judges[0]?.tokens_in).toBeUndefined();
    expect(second.judges[0]?.cost_usd).toBeUndefined();
    const rebuilt = new JudgeCache(cache.entries());
    expect((await resolveJudges([rule()], signal, config, { cache: rebuilt, judge, writer: "w", generation: "g" })).judges[0]?.cached).toBe(true);
    expect(Object.keys(cache.entries()[0]!).sort()).toEqual(["generation", "hash", "match", "model", "signal_hash", "writer"]);
  });

  test("writer, generation, rule hash, URL and model each isolate the cache", async () => {
    const cache = new JudgeCache();
    let calls = 0;
    const judge: Judge = async (req) => { calls++; return { match: false, model: req.model }; };
    const options = { cache, judge, writer: "w", generation: "g" };
    await resolveJudges([rule()], signal, config, options);
    await resolveJudges([rule()], signal, config, { ...options, writer: "w2" });
    await resolveJudges([rule()], signal, config, { ...options, generation: "g2" });
    await resolveJudges([rule("other")], signal, config, options);
    await resolveJudges([rule()], signal, { ...config, llmJudgeLocalUrl: "http://127.0.0.1:99" }, options);
    await resolveJudges([rule()], signal, { ...config, llmJudgeModel: "local/other" }, options);
    expect(calls).toBe(6);
  });

  test("cache holds newest 256 entries FIFO; reading an old entry does not refresh it", async () => {
    const cache = new JudgeCache();
    const judge: Judge = async () => ({ match: false });
    await resolveJudges([rule()], signal, config, { cache, judge });
    for (let i = 0; i < 255; i++) await resolveJudges([rule(String(i))], signal, config, { cache, judge });
    expect((await resolveJudges([rule()], signal, config, { cache, judge })).judges[0]?.cached).toBe(true);
    await resolveJudges([rule("overflow")], signal, config, { cache, judge });
    expect(cache.entries()).toHaveLength(256);
    expect(cache.entries().some((entry) => entry.hash === rule().hash)).toBe(false);
    expect((await resolveJudges([rule()], signal, config, { cache, judge })).judges[0]?.cached).toBe(false);
  });

  test("identical in-flight work shares one promise", async () => {
    let calls = 0;
    const cache = new JudgeCache();
    const judge: Judge = async () => { calls++; await delay(10); return { match: true }; };
    const results = await Promise.all([resolveJudges([rule()], signal, config, { cache, judge }),
      resolveJudges([rule()], signal, config, { cache, judge })]);
    expect(calls).toBe(1);
    expect(results.every((result) => result.decisions.get(rule().hash))).toBe(true);
  });

  test("whole-event deadline cancels one request and skips remaining requests without charging them", async () => {
    let calls = 0;
    let aborted = false;
    const judge: Judge = async (_req, abort) => {
      calls++;
      abort.addEventListener("abort", () => { aborted = true; });
      await delay(40);
      return { match: true };
    };
    const cache = new JudgeCache();
    const result = await resolveJudges([rule(), rule("later")], signal, { ...config, llmJudgeTimeoutMs: 10 }, { cache, judge });
    expect(calls).toBe(1);
    expect(aborted).toBe(true);
    expect(result.judges.map((trace) => trace.status)).toEqual(["timeout", "timeout"]);
    expect(result.budgetSpent).toBe(64);
    await delay(45);
    expect(cache.entries()).toHaveLength(0);
    expect([...result.decisions.values()]).toEqual([false, false]);
  });

  test("navigation and external cancellation discard late responses", async () => {
    for (const mode of ["navigation", "abort"]) {
      let current = true;
      const controller = new AbortController();
      const cache = new JudgeCache();
      const result = await resolveJudges([rule()], signal, config, { cache, signal: controller.signal, isCurrent: () => current,
        judge: async () => { if (mode === "navigation") current = false; else controller.abort(); return { match: true }; } });
      expect(result.decisions.get(rule().hash)).toBe(false);
      expect(cache.entries()).toHaveLength(0);
      expect(result.judges[0]?.status).toBe("timeout");
    }
  });

  test("skip oversized candidates, reserve regex bodies, retain false/error input, release nondelivery bodies", async () => {
    const rules = [rule("oversized", { body: "x".repeat(200) }), rule("false"), rule("error"), rule("true")];
    let calls = 0;
    const judge: Judge = async () => {
      calls++;
      if (calls === 2) throw new Error("transport");
      return { match: calls === 3 };
    };
    const result = await resolveJudges(rules, signal, { ...config, injectBudget: 220 }, { judge, reservedBudget: 10 });
    expect(result.judges.map((trace) => trace.status)).toEqual(["budget", "false", "error", "true"]);
    expect(result.budgetSpent).toBe(192);
    expect(result.totalBudgetSpent).toBe(207);
    const shadow = await resolveJudges([rule("s", { state: "shadow" })], signal, config, { judge: async () => ({ match: true }) });
    const holdout = await resolveJudges([rule()], signal, config, { judge: async () => ({ match: true }), nonDelivering: new Set([rule().hash]) });
    expect(shadow.totalBudgetSpent).toBe(64);
    expect(holdout.totalBudgetSpent).toBe(64);
  });

  test("trace limit truncates diagnostics only", async () => {
    const rules = Array.from({ length: 45 }, (_, i) => rule(String(i)));
    const result = await resolveJudges(rules, signal, config, { judge: async () => ({ match: true }) });
    expect(result.judges).toHaveLength(40);
    expect(result.judges_truncated).toBe(true);
    expect([...result.decisions.values()].filter(Boolean)).toHaveLength(45);
  });

  test("captured decisions validate, deduplicate, digest and use the same resolver/budget", async () => {
    const row = { rule_hash: rule().hash, signal_hash: canonicalJudgeSignal(signal).hash, match: true, model: "local/test", cost_usd: 0 };
    const text = JSON.stringify(row) + "\n";
    const captured = parseCapturedJudge(text + text);
    expect(captured.digest).toBe(hash(text + text));
    expect(captured.models).toEqual(["local/test"]);
    expect(() => parseCapturedJudge(text + JSON.stringify({ ...row, match: false }))).toThrow();
    expect(() => parseCapturedJudge(JSON.stringify({ ...row, cost_usd: -1 }))).toThrow();
    expect(() => parseCapturedJudge(JSON.stringify({ ...row, reasoning: "extra" }))).toThrow();
    expect(() => parseCapturedJudge(JSON.stringify({ ...row, rule_hash: "bad" }))).toThrow();
    const result = await resolveJudges([rule()], signal, { ...config, llmJudgeEnabled: false }, { judge: captured.judge, offline: true });
    expect(result.decisions.get(rule().hash)).toBe(true);
    expect(result.budgetSpent).toBe(64);
    const missing = await resolveJudges([rule("missing")], signal, config, { judge: captured.judge, offline: true });
    expect(missing.unscorable.has(rule("missing").hash)).toBe(true);
    expect(missing.budgetSpent).toBe(0);
    const incomplete = await resolveJudges([rule()], { event: "result", fields: {} }, config, { judge: captured.judge, offline: true });
    expect(incomplete.unscorable.has(rule().hash)).toBe(true);
  });
});

test("captured JSON rejects duplicate literal and escaped keys", () => {
  const prefix = `{"rule_hash":"${rule().hash}","signal_hash":"${canonicalJudgeSignal(signal).hash}","model":"local/test",`;
  expect(() => parseCapturedJudge(prefix + '"match":true,"match":false}')).toThrow();
  expect(() => parseCapturedJudge(prefix + '"match":true,"ma\\u0074ch":false}')).toThrow();
});

test("resolveJudges enforces when: flow: via activeFlows before invoking judge", async () => {
  let judgeCalls = 0;
  const judge: Judge = async () => {
    judgeCalls++;
    return { match: true };
  };
  const r = rule("flow-llm", { when: [{ kind: "flow", scope: "pack", id: "ship", step: "open" }] });
  const off = await resolveJudges([r], signal, config, { judge, activeFlows: [{ key: "pack/ship", step: "close" }] });
  expect(judgeCalls).toBe(0);
  expect(off.decisions.size).toBe(0);
  const on = await resolveJudges([r], signal, config, { judge, activeFlows: [{ key: "pack/ship", step: "open" }] });
  expect(judgeCalls).toBe(1);
  expect(on.decisions.get(r.hash)).toBe(true);
});

test("resolveJudges and resolveSignal enforce per-segment cmd and per-path unless: on llm: rules", async () => {
  const allowCfg: Config = { ...config, llmJudgeAllowBlocks: true };
  const cmdRule = parseReflex('---\non: tool\nmatch: llm:"is dangerous"\nunless: cmd "git push --dry-run"\ndo: block\n---\nBlocked.\n', "cmd-llm.md", "project");
  if ("message" in cmdRule) throw new Error(cmdRule.message);
  let calls = 0;
  const judge: Judge = async () => { calls++; return { match: true }; };

  const safeCmdSig: Signal = { event: "tool", fields: { tool: "bash", command: "git push --dry-run" } };
  const badCmdSig: Signal = { event: "tool", fields: { tool: "bash", command: "git push --dry-run && git push --force" } };
  expect((await resolveJudges([cmdRule], safeCmdSig, allowCfg, { judge })).decisions.size).toBe(0);
  expect((await resolveSignal([cmdRule], safeCmdSig, allowCfg, { judge })).verdict.block).toBeUndefined();
  expect(calls).toBe(0);

  const resBadCmd = await resolveSignal([cmdRule], badCmdSig, allowCfg, { judge });
  expect(calls).toBe(1);
  expect(resBadCmd.verdict.block?.reflex.id).toBe("cmd-llm");

  const pathRule = parseReflex('---\non: tool\nmatch: llm:"is dangerous"\nunless: path_glob:src/safe/**\ndo: block\n---\nBlocked.\n', "path-llm.md", "project");
  if ("message" in pathRule) throw new Error(pathRule.message);
  const safePathSig: Signal = { event: "tool", fields: { tool: "edit" }, paths: ["src/safe/a.ts", "src/safe/ok.ts"] };
  const badPathSig: Signal = { event: "tool", fields: { tool: "edit" }, paths: ["src/bad.ts", "src/safe/ok.ts"] };
  expect((await resolveJudges([pathRule], safePathSig, allowCfg, { judge })).decisions.size).toBe(0);
  expect((await resolveSignal([pathRule], safePathSig, allowCfg, { judge })).verdict.block).toBeUndefined();
  expect(calls).toBe(1);

  const resBadPath = await resolveSignal([pathRule], badPathSig, allowCfg, { judge });
  expect(calls).toBe(2);
  expect(resBadPath.verdict.block?.reflex.id).toBe("path-llm");

  const preRule = parseReflex('---\non: tool\nmatch: llm:"is dangerous"\nmatch-regex: command~git\nunless: cmd "git push --dry-run"\ndo: block\n---\nBlocked.\n', "pre-llm.md", "project");
  if ("message" in preRule) throw new Error(preRule.message);
  const preMissSig: Signal = { event: "tool", fields: { tool: "bash", command: "git push --dry-run && echo ok" } };
  const preRes = await resolveJudges([preRule], preMissSig, allowCfg, { judge });
  expect(preRes.judges[0]?.status).toBe("prefilter");
  expect(calls).toBe(2);
});
