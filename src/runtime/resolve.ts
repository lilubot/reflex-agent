import { eligible, evaluate, regexMatches, unlessAllowsRule } from "../core/evaluate.ts";
import type { MatcherResolution } from "../core/evaluate.ts";
import { checkForecast } from "../core/forecast.ts";
import type { ForecastFrame } from "../core/forecast.ts";
import { resolveJudges, validJudgeModel, validJudgeUrl } from "../core/judge.ts";
import type { JudgeOptions } from "../core/judge.ts";
import type { ActiveFlowRef, Config, Flow, ForecastCheck, ForecastFileV1, JudgeTrace, Reflex, Signal, Verdict } from "../types.ts";

export interface SignalMetadata {
 judges?: JudgeTrace[];
 judges_truncated?: true;
 forecast_checks?: ForecastCheck[];
}
export interface SignalResolution extends SignalMetadata {
 verdict: Verdict;
 unscorable?: Set<string>;
 matcherResolution?: MatcherResolution;
}

export function judgeUnavailable(config: Config): string | undefined {
 if (!config.llmJudgeEnabled || (validJudgeUrl(config.llmJudgeLocalUrl) && validJudgeModel(config.llmJudgeModel))) return undefined;
 return "local judge unavailable — valid literal-loopback URL and nonempty model identifier required";
}

/** One resolution path for both hosts and explicit offline replays. */
export async function resolveSignal(reflexes: Reflex[], signal: Signal, config: Config, options: JudgeOptions & {
 paused?: boolean;
 flows?: Flow[];
 forecast?: ForecastFileV1;
 frames?: readonly ForecastFrame[];
 activeFlows?: readonly ActiveFlowRef[];
} = {}): Promise<SignalResolution> {
 const activeFlows = options.activeFlows;
 const flowResolution: MatcherResolution = {
  ...(activeFlows !== undefined ? { activeFlows } : {}),
  ...(options.kind !== undefined ? { kind: options.kind } : {}),
  ...(options.model !== undefined ? { model: options.model } : {}),
  ...(options.env !== undefined ? { env: options.env } : {}),
 };
 const forecastDecisions = new Map<string, boolean>();
 const checks: ForecastCheck[] = [];
 if (!options.paused) {
  for (const rule of reflexes) {
   if (!rule.forecast || !regexMatches(rule, signal, flowResolution)) continue;
   const trace = checkForecast(rule, options.flows ?? [], options.frames ?? [], options.forecast);
   if (!trace) continue;
   forecastDecisions.set(rule.hash, trace.status === "pass");
   if (checks.length < 40) checks.push(trace);
  }
 }
 const deterministic = evaluate(reflexes, signal, config, { forecastDecisions, ...flowResolution });
 const metadata = checks.length ? { forecast_checks: checks } : {};
 if (options.paused || deterministic.block || deterministic.ask) return { verdict: deterministic, matcherResolution: { forecastDecisions, ...flowResolution }, ...metadata };
 const candidates = reflexes.filter((rule) => eligible(rule, signal, flowResolution) && unlessAllowsRule(rule, signal, false) && (!rule.forecast || !regexMatches(rule, signal, flowResolution) || forecastDecisions.get(rule.hash) === true));
 if (!candidates.some((rule) => rule.match.kind === "llm")) return { verdict: deterministic, matcherResolution: { forecastDecisions, ...flowResolution }, ...metadata };
 const resolved = await resolveJudges(candidates, signal, config, {
  ...options,
  reservedBudget: deterministic.inject.reduce((n, fired) => n + fired.reflex.body.length, 0),
 });
 return {
  verdict: evaluate(reflexes, signal, config, { ...resolved, forecastDecisions, ...flowResolution }),
  matcherResolution: { ...resolved, forecastDecisions, ...flowResolution },
  unscorable: resolved.unscorable,
  ...(resolved.judges.length ? { judges: resolved.judges } : {}),
  ...(resolved.judges_truncated ? { judges_truncated: true } : {}),
  ...metadata,
 };
}

export const signalMetadata = ({ judges, judges_truncated, forecast_checks }: SignalResolution) => ({
 ...(judges ? { judges } : {}),
 ...(judges_truncated ? { judges_truncated } : {}),
 ...(forecast_checks ? { forecast_checks } : {}),
});
