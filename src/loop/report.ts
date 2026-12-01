// Node-compatible entry for the standalone report; scoring stays in the runtime.
export { outcomesByHash, usageComparison, type Outcome, type UsageComparison } from "./outcome";
export { checkRow } from "./log";
export { loadConfig } from "./config";
export { flowRunStats, flowRunReportLines, type FlowRunStat } from "./dashboard";
