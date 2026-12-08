// Run all reproducible Reflex v0.3.0 demos sequentially in isolated temp sandboxes.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEMOS = [
  "demo-1-verify-latch.mjs",
  "demo-2-compile-graph.mjs",
  "demo-3-shadow-report.mjs",
];

for (const file of DEMOS) {
  const fullPath = join(HERE, file);
  const res = spawnSync(process.execPath, [fullPath], {
    stdio: "inherit",
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if ((res.status ?? 1) !== 0) {
    process.exitCode = res.status ?? 1;
    break;
  }
}
