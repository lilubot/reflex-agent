import { afterEach, beforeEach, describe, test } from "bun:test";
import { SkipError, type E2ECase, type TierNumber } from "./lib/types.ts";
import {
  createTrackedRunContext,
  discoverCases,
  filterCases,
  restoreSandboxEnv,
  snapshotSandboxEnv,
} from "./runner.ts";

const liveRequested = process.env.REFLEX_E2E_LIVE === "1" || process.argv.includes("--live");
const waveFilter = process.env.REFLEX_E2E_WAVE === "shipped" ? "shipped" : "all";

const ALL_CASES = filterCases(await discoverCases(), { wave: waveFilter });
const TIERS: readonly TierNumber[] = [1, 2, 3, 4, 5];

let savedEnv: Map<string, string | undefined> | undefined;
let currentTracked = createTrackedRunContext(liveRequested);

beforeEach(() => {
  savedEnv = snapshotSandboxEnv();
  currentTracked = createTrackedRunContext(liveRequested);
});

afterEach(() => {
  currentTracked.cleanupAll();
  if (savedEnv) {
    restoreSandboxEnv(savedEnv);
    savedEnv = undefined;
  }
});

function shouldSkipCase(tc: E2ECase): boolean {
  return Boolean(tc.liveOnly && !liveRequested);
}

for (const tier of TIERS) {
  const cases = ALL_CASES.filter((c) => c.tier === tier);
  if (cases.length === 0) continue;
  describe(`E2E Tier ${tier}`, () => {
    for (const tc of cases) {
      const label = `${tc.id} (${tc.features.join(",")}/T${tc.tier}): ${tc.name}`;
      const skip = shouldSkipCase(tc);
      const runCase = async () => {
        try {
          await tc.run(currentTracked.ctx);
        } catch (err) {
          if (err instanceof SkipError) {
            if (tc.liveOnly) return;
            throw new Error(`Non-liveOnly case ${tc.id} threw SkipError: ${err.message}`);
          }
          throw err;
        }
      };
      if (tc.liveOnly) {
        test.skipIf(skip)(label, runCase, tc.timeoutMs ?? 120_000);
      } else if (tc.timeoutMs) {
        test(label, runCase, tc.timeoutMs);
      } else {
        test(label, runCase);
      }
    }
  });
}
