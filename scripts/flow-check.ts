// `pnpm flow:check [--scope user|project|pack] <file-or-dir>…` — exhaustive flow check for CI (SPEC §13.7). Exit 1 on any error.
// `--scope` sets the runtime scope of the file/dir arguments after it, until the next `--scope` (default user).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { checkFlowInventory, flowReport, inspectFlow, isFlowFile } from "../src/core/index.ts";
import type { Flow, ReflexScope } from "../src/types.ts";

const SCOPES: readonly ReflexScope[] = ["user", "project", "pack"];
const usage = (message: string): never => {
  console.error(`flow:check: ${message}`);
  process.exit(2);
};
const scoped = new Map<string, ReflexScope>();
let scope: ReflexScope = "user";
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--scope" || arg.startsWith("--scope=")) {
    const value = arg === "--scope" ? args[++i] : arg.slice("--scope=".length);
    if (!SCOPES.includes(value as ReflexScope)) usage(`--scope needs one of ${SCOPES.join("|")}, got ${value === undefined ? "nothing" : `"${value}"`}`);
    scope = value as ReflexScope;
    continue;
  }
  if (arg.startsWith("--")) usage(`unknown option "${arg}"`);
  for (const path of statSync(arg).isDirectory() ? readdirSync(arg).filter((n) => n.endsWith(".md")).map((n) => join(arg, n)) : [arg]) {
    if (scoped.get(path) !== undefined && scoped.get(path) !== scope) usage(`"${path}" supplied under both ${scoped.get(path)} and ${scope}`);
    scoped.set(path, scope);
  }
}
const files = [...scoped].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
let failed = false;
let checked = 0;
const flows: Flow[] = [];
for (const [path, fileScope] of files) {
  const content = readFileSync(path, "utf8");
  if (!isFlowFile(content)) continue;
  checked++;
  const r = inspectFlow(content, path, fileScope, true);
  if ("message" in r) {
    failed = true;
    console.log(flowReport(path, r).join("\n"));
  } else flows.push(r.flow);
}
// A supplied root file alone intentionally has no implicit neighboring inventory.
const reports = checkFlowInventory(flows);
for (const flow of flows) {
  const key = `${flow.scope}/${flow.id}`;
  const check = reports.get(key)!;
  if (check.errors.length) failed = true;
  console.log(flowReport(flow.path, { flow, check }).join("\n"));
  if (flow.steps.some(s => s.run)) console.log(`  stack root ${key}: reachable ${check.reachable}, transitions ${check.transitions}`);
}
if (checked === 0) {
  console.error("flow:check: no flow files found");
  process.exit(1);
}
process.exit(failed ? 1 : 0);
