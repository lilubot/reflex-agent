import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DEFAULT_CONFIG, type Config } from "../types";
import { effectiveWorkPattern } from "./work";
import { validJudgeModel, validJudgeUrl } from "../core/judge";
import { compileSessionBoundPattern } from "./learn/command";

/** `<home>/config.json` over DEFAULT_CONFIG. Unknown keys ignored; wrong type per key → that key's default. */
export function loadConfig(home: string): Config {
  const file = join(home, "config.json");
  let raw: unknown;
  if (existsSync(file)) {
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      raw = undefined; // corrupt config must never take the host down
    }
  }
  const cfg: Config = { ...DEFAULT_CONFIG, sessionBoundPatterns: [...DEFAULT_CONFIG.sessionBoundPatterns] };
  if (!raw || typeof raw !== "object") return cfg;
  const o = raw as Record<string, unknown>;
  if (o.autonomy === "review" || o.autonomy === "inject-only" || o.autonomy === "auto") cfg.autonomy = o.autonomy;
  if (o.learnedWrites === "review" || o.learnedWrites === "auto") cfg.learnedWrites = o.learnedWrites;
  if (typeof o.learnedInRepo === "boolean") cfg.learnedInRepo = o.learnedInRepo;
  // Counts and thresholds are whole numbers ≥ 1: a zero, negative or fractional budget
  // or cap is a misconfiguration, not a policy, and keeps that key's default.
  const int = (key: "injectBudget" | "maxActive" | "promoteAfter" | "pruneAfterDays" | "maxStopBlocks" | "flowStuckAfter", min: number, max = Number.POSITIVE_INFINITY): void => {
    const v = o[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max) cfg[key] = v;
  };
  int("injectBudget", 1);
  int("maxActive", 1);
  int("promoteAfter", 1);
  int("pruneAfterDays", 1);
  int("maxStopBlocks", 1, 50);
  int("flowStuckAfter", 1, 20);
  if (typeof o.outcomeMinSamples === "number" && Number.isInteger(o.outcomeMinSamples) && o.outcomeMinSamples >= 1) cfg.outcomeMinSamples = o.outcomeMinSamples; // 0/negative would judge with no control evidence
  if (typeof o.holdout === "number" && o.holdout >= 0 && o.holdout <= 0.5) cfg.holdout = o.holdout; // never withhold a rule from most sessions
  // The one ratio knob outside `int`: an override share must lie in [0, 1] (0 and 1 included).
  if (typeof o.demoteOverrideRatio === "number" && o.demoteOverrideRatio >= 0 && o.demoteOverrideRatio <= 1) cfg.demoteOverrideRatio = o.demoteOverrideRatio;
  cfg.workPattern = effectiveWorkPattern(o.workPattern); // an invalid pattern reads as off, never as a partial binding
  if (typeof o.llmJudgeEnabled === "boolean") cfg.llmJudgeEnabled = o.llmJudgeEnabled;
  if (typeof o.llmJudgeAllowBlocks === "boolean") cfg.llmJudgeAllowBlocks = o.llmJudgeAllowBlocks;
  if (typeof o.llmJudgeLocalUrl === "string" && validJudgeUrl(o.llmJudgeLocalUrl)) cfg.llmJudgeLocalUrl = o.llmJudgeLocalUrl;
  if (validJudgeModel(o.llmJudgeModel)) cfg.llmJudgeModel = o.llmJudgeModel;
  if (typeof o.llmJudgeTimeoutMs === "number" && Number.isInteger(o.llmJudgeTimeoutMs) && o.llmJudgeTimeoutMs >= 1 && o.llmJudgeTimeoutMs <= 1000) cfg.llmJudgeTimeoutMs = o.llmJudgeTimeoutMs;
  if (typeof o.forecastFile === "string" && isAbsolute(o.forecastFile) && !o.forecastFile.includes("\0")) cfg.forecastFile = o.forecastFile;
  if (Array.isArray(o.sessionBoundPatterns)) {
    const valid: string[] = [];
    for (const item of o.sessionBoundPatterns) {
      if (valid.length >= 64) break;
      if (typeof item === "string" && compileSessionBoundPattern(item)) valid.push(item);
    }
    cfg.sessionBoundPatterns = valid;
  }
  return cfg;
}
