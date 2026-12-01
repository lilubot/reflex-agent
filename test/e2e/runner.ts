import { resolve } from "node:path";
import { tier1R1Cases } from "./cases/tier1-r1-when-flow.ts";
import { tier1R2Cases } from "./cases/tier1-r2-comma-and.ts";
import { tier1R3Cases } from "./cases/tier1-r3-stdlib-packs.ts";
import { tier1R4Cases } from "./cases/tier1-r4-d1-compiler.ts";
import { tier1R5Cases } from "./cases/tier1-r5-subagent-flows.ts";
import { tier1R6Cases } from "./cases/tier1-r6-recursive-tune.ts";
import { tier2Cases } from "./cases/tier2-boundaries.ts";
import { tier3Cases } from "./cases/tier3-pairwise.ts";
import { tier4Cases } from "./cases/tier4-scenarios.ts";
import { createSandbox, withSandbox } from "./lib/sandbox.ts";
import { SkipError, type E2ECase, type E2EResult, type E2ERunContext, type FeatureTag, type TierNumber } from "./lib/types.ts";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..");

export const ALL_CASES: readonly E2ECase[] = [
  ...tier1R1Cases,
  ...tier1R2Cases,
  ...tier1R3Cases,
  ...tier1R4Cases,
  ...tier1R5Cases,
  ...tier1R6Cases,
  ...tier2Cases,
  ...tier3Cases,
  ...tier4Cases,
];

const VALID_TIERS = new Set<number>([1, 2, 3, 4]);
const VALID_FEATURES = new Set<string>(["R1", "R2", "R3", "R4", "R5", "R6", "CROSS"]);

interface CliArgs {
  tier?: TierNumber;
  feature?: FeatureTag;
  filter?: string;
  json: boolean;
  live: boolean;
  help: boolean;
}

function parseCliArgs(argv: readonly string[]): CliArgs | { error: string } {
  const out: CliArgs = { json: false, live: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--json") {
      out.json = true;
    } else if (arg === "--live") {
      out.live = true;
    } else if (arg === "--tier") {
      const next = argv[++i];
      if (!next) return { error: "--tier requires a value (1|2|3|4)" };
      const num = Number(next);
      if (!Number.isInteger(num) || !VALID_TIERS.has(num)) {
        return { error: `invalid --tier "${next}" (expected 1|2|3|4)` };
      }
      out.tier = num as TierNumber;
    } else if (arg === "--feature") {
      const next = argv[++i]?.toUpperCase();
      if (!next || !VALID_FEATURES.has(next)) {
        return { error: `invalid --feature "${next ?? ""}" (expected R1|R2|R3|R4|R5|R6|CROSS)` };
      }
      out.feature = next as FeatureTag;
    } else if (arg === "--filter") {
      const next = argv[++i];
      if (next === undefined || next === "") return { error: "--filter requires a non-empty substring" };
      out.filter = next;
    } else {
      return { error: `unknown option "${arg}"` };
    }
  }
  return out;
}

const USAGE =
  "usage: bun test/e2e/runner.ts [--tier 1|2|3|4] [--feature R1|R2|R3|R4|R5|R6|CROSS] [--filter <substr>] [--json] [--live]";

export function createE2ERunContext(live = false): E2ERunContext {
  return {
    live,
    repoRoot: REPO_ROOT,
    createSandbox,
    withSandbox,
  };
}

async function main(): Promise<number> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(`e2e: ${parsed.error}`);
    console.error(USAGE);
    return 2;
  }
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }

  const selected = ALL_CASES.filter((c) => {
    if (parsed.tier !== undefined && c.tier !== parsed.tier) return false;
    if (parsed.feature !== undefined && c.feature !== parsed.feature) return false;
    if (parsed.filter !== undefined) {
      const q = parsed.filter.toLowerCase();
      if (!c.id.toLowerCase().includes(q) && !c.title.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  const ctx = createE2ERunContext(parsed.live);

  const results: E2EResult[] = [];
  for (const tc of selected) {
    const start = performance.now();
    try {
      await tc.run(ctx);
      const durationMs = Math.round(performance.now() - start);
      const res: E2EResult = { id: tc.id, tier: tc.tier, feature: tc.feature, title: tc.title, status: "PASS", durationMs };
      results.push(res);
      if (!parsed.json) console.log(`[PASS] ${tc.id} (${tc.feature}/T${tc.tier}, ${durationMs}ms) — ${tc.title}`);
    } catch (err) {
      const durationMs = Math.round(performance.now() - start);
      if (err instanceof SkipError) {
        const res: E2EResult = {
          id: tc.id,
          tier: tc.tier,
          feature: tc.feature,
          title: tc.title,
          status: "SKIP",
          durationMs,
          message: err.message,
        };
        results.push(res);
        if (!parsed.json) console.log(`[SKIP] ${tc.id} (${tc.feature}/T${tc.tier}, ${durationMs}ms) — ${err.message}`);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        const res: E2EResult = {
          id: tc.id,
          tier: tc.tier,
          feature: tc.feature,
          title: tc.title,
          status: "FAIL",
          durationMs,
          message,
        };
        results.push(res);
        if (!parsed.json) {
          console.log(`[FAIL] ${tc.id} (${tc.feature}/T${tc.tier}, ${durationMs}ms) — ${tc.title}`);
          console.log(`       ${message}`);
        }
      }
    }
  }

  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const skipped = results.filter((r) => r.status === "SKIP").length;

  if (parsed.json) {
    console.log(
      JSON.stringify(
        {
          total: results.length,
          passed,
          failed,
          skipped,
          results,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`\nE2E Summary: ${passed} PASS, ${failed} FAIL, ${skipped} SKIP (${results.length} total)`);
  }

  return results.length > 0 && failed === 0 ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await main());
}
