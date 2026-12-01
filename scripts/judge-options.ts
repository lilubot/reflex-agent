import { readBounded } from "../src/core/load.ts";
import { createLocalJudge, parseCapturedJudge, validJudgeModel } from "../src/core/judge.ts";
import type { Judge } from "../src/core/judge.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import type { Config } from "../src/types.ts";

export interface JudgeArtifact {
 models: string[];
 decision_file_sha256?: string;
}
export interface OfflineJudgeOptions {
 judge?: Judge;
 config?: Config;
 metadata?: JudgeArtifact;
}

/** Explicit replay consent only: never consult a runtime home config or enable networking by default. */
export function offlineJudgeOptions(argv: string[]): OfflineJudgeOptions {
 const option = (name: string) => {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  if (argv.lastIndexOf(name) !== index || !argv[index + 1] || argv[index + 1]!.startsWith("--")) throw new Error(`${name} needs one value`);
  return argv[index + 1]!;
 };
 const captured = option("--judge");
 const local = option("--judge-local");
 const model = option("--judge-model");
 if (captured && local) throw new Error("--judge and --judge-local are mutually exclusive");
 if (model !== undefined && !validJudgeModel(model)) throw new Error("invalid --judge-model");
 if (!captured && !local) {
  if (model !== undefined) throw new Error("--judge-model needs --judge or --judge-local");
  return {};
 }
 const config = { ...DEFAULT_CONFIG, llmJudgeAllowBlocks: true, llmJudgeModel: model ?? "" };
 if (captured) {
  const read = readBounded(captured, 64 * 1024 * 1024);
  if (read.err || !read.content) throw new Error(read.err ?? "unreadable captured decisions");
  const parsed = parseCapturedJudge(new TextDecoder("utf-8", { fatal: true }).decode(read.content));
  return { judge: parsed.judge, config, metadata: { models: parsed.models, decision_file_sha256: parsed.digest } };
 }
 if (!model) throw new Error("--judge-local requires --judge-model");
 return { judge: createLocalJudge(local!), config: { ...config, llmJudgeLocalUrl: local! }, metadata: { models: [model] } };
}
