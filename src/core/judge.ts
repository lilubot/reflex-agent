import { createHash } from "node:crypto";
import { request } from "node:http";
import { performance } from "node:perf_hooks";
import { scrub } from "../loop/scrub.ts";
import { DEFAULT_FIELD, type ActiveFlowRef, type Config, type JudgeTrace, type Reflex, type ReflexEvent, type Signal } from "../types.ts";
import { eligible, unlessAllowsRule } from "./evaluate.ts";
import { parseStrictJSON } from "./json.ts";

const INPUT_CAP = 20_000;
const RESPONSE_CAP = 8 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const FIELDS: Record<ReflexEvent, readonly string[]> = {
  prompt: ["text"],
  tool: ["command", "content", "path", "tool"],
  result: ["error", "text", "tool"],
  stop: ["session_tools", "text", "tool_calls", "tools"],
};
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export interface JudgeRequest {
  version: 1;
  model: string;
  predicate: string;
  rule_hash: string;
  signal_hash: string;
  signal: { event: ReflexEvent; fields: Record<string, string> };
}
export interface JudgeResponse {
  match: boolean;
  model?: string;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
}
export type Judge = ((request: JudgeRequest, signal: AbortSignal) => Promise<unknown>) & {
  has?: (ruleHash: string, signalHash: string) => boolean;
};
export interface JudgeCacheEntry {
  writer: string;
  generation: string;
  hash: string;
  signal_hash: string;
  match: boolean;
  model: string;
}

export function validJudgeModel(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(value) && scrub(value) === value;
}

/** Check the original spelling: URL normalizes shorthand, encoded and integer IPv4 hosts. */
export function validJudgeUrl(value: unknown): value is string {
  if (typeof value !== "string" || /[\s\\\u0000-\u001f\u007f]/.test(value)) return false;
  const literal = /^http:\/\/(127\.0\.0\.1|\[::1\]):([0-9]{1,5})(?:\/[^?#]*)?$/.exec(value);
  if (!literal || Number(literal[2]) < 1 || Number(literal[2]) > 65535) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

export function canonicalJudgeSignal(signal: Signal): { signal: JudgeRequest["signal"]; canonical: string; hash: string } {
  const fields: Record<string, string> = {};
  for (const key of FIELDS[signal.event]) {
    const value = signal.fields[key];
    // Scrub the complete value first: slicing a credential can hide its identifying suffix.
    if (typeof value === "string") fields[key] = scrub(value).slice(0, INPUT_CAP);
  }
  const safe = { event: signal.event, fields };
  const canonical = JSON.stringify(safe);
  return { signal: safe, canonical, hash: digest(canonical) };
}

function response(value: unknown, model?: string): JudgeResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid judge response");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => !["match", "model", "tokens_in", "tokens_out", "cost_usd"].includes(key)) ||
      typeof row.match !== "boolean") throw new Error("Invalid judge response");
  if (Object.hasOwn(row, "model") && (!validJudgeModel(row.model) || (model && row.model !== model))) throw new Error("Judge model mismatch");
  for (const key of ["tokens_in", "tokens_out", "cost_usd"] as const) {
    if (!Object.hasOwn(row, key)) continue;
    const n = row[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || (key !== "cost_usd" && !Number.isSafeInteger(n))) {
      throw new Error("Invalid judge usage");
    }
  }
  return row as unknown as JudgeResponse;
}

/** Direct Node HTTP ignores proxy environment variables and never follows redirects. */
export function createLocalJudge(value: string, httpRequest: typeof request = request): Judge {
  if (!validJudgeUrl(value)) throw new Error("Judge URL must use a literal loopback host and explicit port");
  const url = new URL(value);
  return (body, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("Judge cancelled")); return; }
    const req = httpRequest(url, { method: "POST", agent: false, signal,
      headers: { "content-type": "application/json" } }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error("Judge HTTP status"));
        res.destroy();
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > RESPONSE_CAP) {
          reject(new Error("Judge response too large"));
          res.destroy();
          req.destroy();
        } else chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve(response(parseStrictJSON(Buffer.concat(chunks).toString("utf8")), body.model)); }
        catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

/** Parse explicit offline input only; never open a file or enable the runtime implicitly. */
export function parseCapturedJudge(text: string): { judge: Judge; digest: string; models: string[]; has: (ruleHash: string, signalHash: string) => boolean } {
  const rows = new Map<string, JudgeResponse>();
  const models = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const value = parseStrictJSON(line);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid captured judge decision");
    const row = value as Record<string, unknown>;
    const { rule_hash, signal_hash, ...answer } = row;
    if (typeof rule_hash !== "string" || !HASH.test(rule_hash) || typeof signal_hash !== "string" || !HASH.test(signal_hash) ||
        !validJudgeModel(answer.model)) throw new Error("Invalid captured judge identity");
    const checked = response(answer);
    const key = `${rule_hash}:${signal_hash}`;
    const prior = rows.get(key);
    const canonical = (r: JudgeResponse) => JSON.stringify([r.match, r.model, r.tokens_in, r.tokens_out, r.cost_usd]);
    if (prior && canonical(prior) !== canonical(checked)) throw new Error("Conflicting captured judge decision");
    rows.set(key, checked);
    models.add(answer.model);
  }
  const has = (ruleHash: string, signalHash: string) => rows.has(`${ruleHash}:${signalHash}`);
  const judge: Judge = async (req) => {
    const found = rows.get(`${req.rule_hash}:${req.signal_hash}`);
    if (!found) throw new Error("Captured judge input is unscorable");
    return response(found, req.model || undefined);
  };
  judge.has = has;
  return { digest: digest(text), models: [...models].sort(), judge, has };
}

const cacheKey = (e: Pick<JudgeCacheEntry, "writer" | "generation" | "hash" | "signal_hash">) =>
  JSON.stringify([e.writer, e.generation, e.hash, e.signal_hash]);

export class JudgeCache {
  private readonly decisions = new Map<string, JudgeCacheEntry>();
  readonly pending = new Map<string, Promise<JudgeResponse>>();

  constructor(entries: readonly JudgeCacheEntry[] = []) {
    for (const entry of entries) {
      if (typeof entry.writer === "string" && typeof entry.generation === "string" && HASH.test(entry.hash) &&
          HASH.test(entry.signal_hash) && typeof entry.match === "boolean" && validJudgeModel(entry.model)) this.set(entry);
    }
  }
  get(entry: Pick<JudgeCacheEntry, "writer" | "generation" | "hash" | "signal_hash">): JudgeCacheEntry | undefined {
    return this.decisions.get(cacheKey(entry));
  }
  set(entry: JudgeCacheEntry): void {
    const key = cacheKey(entry);
    // Rebuilt journal duplicates keep the newest decision without making hits LRU.
    this.decisions.delete(key);
    this.decisions.set(key, { writer: entry.writer, generation: entry.generation, hash: entry.hash,
      signal_hash: entry.signal_hash, match: entry.match, model: entry.model });
    if (this.decisions.size > 256) this.decisions.delete(this.decisions.keys().next().value!);
  }
  entries(): JudgeCacheEntry[] { return [...this.decisions.values()].map((entry) => ({ ...entry })); }
}

export interface JudgeOptions {
  judge?: Judge;
  cache?: JudgeCache;
  writer?: string;
  generation?: string;
  reservedBudget?: number;
  nonDelivering?: ReadonlySet<string>;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  offline?: boolean;
  activeFlows?: readonly ActiveFlowRef[];
  kind?: string;
  model?: string;
  env?: string;
}
export interface JudgeResolution {
  decisions: Map<string, boolean>;
  judges: JudgeTrace[];
  judges_truncated?: true;
  /** Input only: pass to evaluate; selected inject bodies are charged there. */
  budgetSpent: number;
  inputBudgetSpent: number;
  totalBudgetSpent: number;
  /** Missing recorded inputs/decisions must not be reported as measured false answers. */
  unscorable: Set<string>;
}

/** Opaque key shared with custom-journal readers; config changes cannot reuse old decisions. */
export function judgeCacheGeneration(config: Config, generation: string): string {
  return JSON.stringify([generation, config.llmJudgeLocalUrl, config.llmJudgeModel,
    config.llmJudgeEnabled, config.llmJudgeAllowBlocks, config.llmJudgeTimeoutMs]);
}

/** Resolve eligible LLM candidates after deterministic guards and forecast gates, in load order. */
export async function resolveJudges(candidates: readonly Reflex[], signal: Signal, config: Config,
  options: JudgeOptions = {}): Promise<JudgeResolution> {
  const result: JudgeResolution = { decisions: new Map(), judges: [], budgetSpent: 0, inputBudgetSpent: 0,
    totalBudgetSpent: options.reservedBudget ?? 0, unscorable: new Set() };
  const safe = canonicalJudgeSignal(signal);
  const cache = options.cache ?? new JudgeCache();
  const generation = judgeCacheGeneration(config, options.generation ?? "");
  const writer = options.writer ?? "";
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timeout = Number.isInteger(config.llmJudgeTimeoutMs) && config.llmJudgeTimeoutMs >= 1 && config.llmJudgeTimeoutMs <= 1000
    ? config.llmJudgeTimeoutMs : 250;
  const deadline = performance.now() + timeout;
  const timer = setTimeout(abort, timeout);
  let judge = options.judge;
  const available = options.offline ? !!judge
    : config.llmJudgeEnabled && validJudgeUrl(config.llmJudgeLocalUrl) && validJudgeModel(config.llmJudgeModel);
  if (available && !judge) judge = createLocalJudge(config.llmJudgeLocalUrl);
  const current = () => !controller.signal.aborted && (options.isCurrent?.() ?? true);
  try {
    for (const rule of candidates) {
      if (rule.match.kind !== "llm" || !eligible(rule, signal, { activeFlows: options.activeFlows, kind: options.kind, model: options.model, env: options.env }) || !unlessAllowsRule(rule, signal, false)) continue;
      result.decisions.set(rule.hash, false);
      const trace: JudgeTrace = { hash: rule.hash, signal_hash: safe.hash, status: "error", elapsed_ms: 0, cached: false };
      const addTrace = () => {
        if (result.judges.length < 40) result.judges.push(trace);
        else result.judges_truncated = true;
      };
      const prefilter = rule.match.prefilter;
      const prefilterValue = prefilter ? signal.fields[prefilter.field ?? DEFAULT_FIELD[signal.event]] : undefined;
      const missingPrefilterField = prefilter !== undefined && prefilterValue === undefined && !(prefilter.field === "path" && signal.paths !== undefined);
      if (prefilter && (missingPrefilterField || !unlessAllowsRule(rule, signal, true))) {
        if (options.offline && missingPrefilterField) result.unscorable.add(rule.hash);
        trace.status = "prefilter"; addTrace(); continue;
      }
      if (!available) {
        if (options.offline) result.unscorable.add(rule.hash);
        trace.status = "disabled"; addTrace(); continue;
      }
      if (rule.do !== "inject" && !config.llmJudgeAllowBlocks) { trace.status = "disallowed"; addTrace(); continue; }
      if (signal.fields[signal.event === "tool" ? "tool" : DEFAULT_FIELD[signal.event]] === undefined ||
          (judge?.has && !judge.has(rule.hash, safe.hash))) {
        result.unscorable.add(rule.hash); addTrace(); continue;
      }
      if (!current() || performance.now() >= deadline) { trace.status = "timeout"; addTrace(); continue; }
      const input = rule.match.predicate.length + safe.canonical.length;
      const body = rule.do === "inject" ? rule.body.length : 0;
      if (result.totalBudgetSpent + input + body > config.injectBudget) { trace.status = "budget"; addTrace(); continue; }
      result.budgetSpent += input;
      result.inputBudgetSpent += input;
      result.totalBudgetSpent += input;
      const identity = { writer, generation, hash: rule.hash, signal_hash: safe.hash };
      const cached = cache.get(identity);
      if (cached) {
        trace.status = cached.match ? "true" : "false";
        trace.cached = true;
        trace.model = cached.model;
        result.decisions.set(rule.hash, cached.match);
      } else {
        const start = performance.now();
        const key = cacheKey(identity);
        let pending = cache.pending.get(key);
        const owned = !pending;
        let rejectCancelled: ((reason: Error) => void) | undefined;
        const cancelled = () => rejectCancelled?.(new Error("Judge cancelled"));
        const cancel = new Promise<never>((_, reject) => { rejectCancelled = reject; });
        if (controller.signal.aborted) cancelled();
        else controller.signal.addEventListener("abort", cancelled, { once: true });
        try {
          if (!pending) {
            const req: JudgeRequest = { version: 1, model: config.llmJudgeModel, predicate: rule.match.predicate,
              rule_hash: rule.hash, signal_hash: safe.hash, signal: safe.signal };
            pending = Promise.race([Promise.resolve().then(() => judge!(req, controller.signal)), cancel])
              .then((value) => response(value, config.llmJudgeModel || undefined));
            cache.pending.set(key, pending);
          }
          const answer = await Promise.race([pending, cancel]);
          if (!current() || performance.now() >= deadline) throw new Error("Judge cancelled");
          const model = answer.model ?? config.llmJudgeModel;
          if (!validJudgeModel(model)) throw new Error("Missing judge model");
          trace.status = answer.match ? "true" : "false";
          trace.model = model;
          if (answer.tokens_in !== undefined) trace.tokens_in = answer.tokens_in;
          if (answer.tokens_out !== undefined) trace.tokens_out = answer.tokens_out;
          if (answer.cost_usd !== undefined) trace.cost_usd = answer.cost_usd;
          result.decisions.set(rule.hash, answer.match);
          cache.set({ ...identity, match: answer.match, model });
        } catch {
          trace.status = !current() || performance.now() >= deadline ? "timeout" : "error";
        } finally {
          controller.signal.removeEventListener("abort", cancelled);
          trace.elapsed_ms = Math.max(0, Math.floor(performance.now() - start));
          if (owned && cache.pending.get(key) === pending) cache.pending.delete(key);
        }
      }
      if (result.decisions.get(rule.hash) && rule.state !== "shadow" && !options.nonDelivering?.has(rule.hash)) result.totalBudgetSpent += body;
      addTrace();
    }
    // A navigation/pause while awaiting any request invalidates the whole event, not just that rule.
    if (options.signal?.aborted || !(options.isCurrent?.() ?? true)) {
      for (const hash of result.decisions.keys()) result.decisions.set(hash, false);
    }
    return result;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}
