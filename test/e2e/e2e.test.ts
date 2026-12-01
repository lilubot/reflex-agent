import { afterEach, beforeEach, describe, test } from "bun:test";
import type { E2ECase, TierNumber } from "./lib/types.ts";
import { ALL_CASES, createE2ERunContext } from "./runner.ts";

const ENV_KEYS = ["REFLEX_HOME", "HOME", "USERPROFILE", "REFLEX_PAUSED"] as const;
const LIVE_CASE_ID = "T4-07";

const liveRequested = process.env.REFLEX_E2E_LIVE === "1" || process.argv.includes("--live");
const hasLiveClaude = liveRequested && Boolean(Bun.which("claude"));

const ctx = createE2ERunContext(liveRequested);

const TIERS: readonly TierNumber[] = [1, 2, 3, 4];

let savedEnv: Record<(typeof ENV_KEYS)[number], string | undefined> | undefined;

beforeEach(() => {
  savedEnv = {
    REFLEX_HOME: process.env.REFLEX_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    REFLEX_PAUSED: process.env.REFLEX_PAUSED,
  };
});

afterEach(() => {
  if (!savedEnv) return;
  for (const key of ENV_KEYS) {
    const val = savedEnv[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  savedEnv = undefined;
});

function shouldSkipCase(tc: E2ECase): boolean {
  if (tc.id !== LIVE_CASE_ID) return false;
  return !liveRequested || !hasLiveClaude;
}

for (const tier of TIERS) {
  const cases = ALL_CASES.filter((c) => c.tier === tier);
  describe(`E2E Tier ${tier}`, () => {
    for (const tc of cases) {
      const label = `${tc.id} (${tc.feature}/T${tc.tier}): ${tc.title}`;
      const skip = shouldSkipCase(tc);
      const runCase = async () => {
        await tc.run(ctx);
      };
      if (tc.id === LIVE_CASE_ID) {
        test.skipIf(skip)(label, runCase, 120_000);
      } else {
        test(label, runCase);
      }
    }
  });
}
