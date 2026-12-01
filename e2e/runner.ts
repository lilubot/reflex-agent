import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createSandbox, SANDBOX_ENV_KEYS, withSandbox } from "./lib/sandbox.ts";
import {
  ALL_FEATURES,
  SkipError,
  type AreaNumber,
  type E2ECase,
  type E2EResult,
  type E2ERunContext,
  type E2ESandboxInterface,
  type FeatureId,
  type TierNumber,
  type WaveStatus,
} from "./lib/types.ts";

export const REPO_ROOT = resolve(import.meta.dir, "..");
export const CASES_DIR = join(import.meta.dir, "cases");

const VALID_TIERS = new Set<number>([1, 2, 3, 4, 5]);
const VALID_AREAS = new Set<number>([1, 2, 3, 4, 5, 6]);
const VALID_FEATURES = new Set<string>(ALL_FEATURES);

export async function discoverCases(): Promise<E2ECase[]> {
  if (!existsSync(CASES_DIR)) return [];
  const files = readdirSync(CASES_DIR)
    .filter((name) => name.endsWith(".cases.ts"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const cases: E2ECase[] = [];
  for (const file of files) {
    const absPath = join(CASES_DIR, file);
    const mod = (await import(pathToFileURL(absPath).href)) as { CASES?: unknown };
    if (!Array.isArray(mod.CASES)) {
      throw new Error(`Case file ${file} must export CASES: E2ECase[]`);
    }
    for (const tc of mod.CASES) {
      cases.push(tc as E2ECase);
    }
  }
  return cases;
}

export function snapshotSandboxEnv(): Map<string, string | undefined> {
  const saved = new Map<string, string | undefined>();
  for (const key of SANDBOX_ENV_KEYS) {
    saved.set(key, process.env[key]);
  }
  return saved;
}

export function restoreSandboxEnv(saved: Map<string, string | undefined>): void {
  for (const [key, val] of saved) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
}

export function createTrackedRunContext(live = false): {
  ctx: E2ERunContext;
  cleanupAll: () => void;
} {
  const tracked = new Set<E2ESandboxInterface>();
  const trackedCreateSandbox = (prefix?: string): E2ESandboxInterface => {
    const sb = createSandbox(prefix);
    tracked.add(sb);
    const origCleanup = sb.cleanup.bind(sb);
    sb.cleanup = () => {
      tracked.delete(sb);
      origCleanup();
    };
    return sb;
  };
  const trackedWithSandbox = async <T>(
    fn: (sb: E2ESandboxInterface) => Promise<T> | T,
    prefix?: string,
  ): Promise<T> => {
    const sb = trackedCreateSandbox(prefix);
    try {
      return await sb.withEnv(() => fn(sb));
    } finally {
      sb.cleanup();
    }
  };
  return {
    ctx: {
      live,
      repoRoot: REPO_ROOT,
      createSandbox: trackedCreateSandbox,
      withSandbox: trackedWithSandbox,
    },
    cleanupAll: () => {
      for (const sb of [...tracked]) {
        try {
          sb.cleanup();
        } catch {
          // ignore cleanup errors
        }
      }
    },
  };
}

export function createE2ERunContext(live = false): E2ERunContext {
  return {
    live,
    repoRoot: REPO_ROOT,
    createSandbox,
    withSandbox,
  };
}

interface CliArgs {
  tier?: TierNumber;
  feature?: FeatureId;
  area?: AreaNumber;
  wave: "shipped" | "all";
  filter?: string;
  json: boolean;
  live: boolean;
  help: boolean;
}

const USAGE =
  "usage: bun e2e/runner.ts [--tier 1|2|3|4|5] [--feature <ID>] [--area 1|2|3|4|5|6] [--wave shipped|all] [--filter <substr>] [--json] [--live]";

function parseCliArgs(argv: readonly string[]): CliArgs | { error: string } {
  const out: CliArgs = { wave: "all", json: false, live: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    const eqIdx = raw.indexOf("=");
    const arg = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    const takeVal = (flag: string): string | { error: string } => {
      if (inlineVal !== undefined) {
        if (inlineVal === "") return { error: `${flag} requires a value` };
        return inlineVal;
      }
      const next = argv[++i];
      if (next === undefined || next === "") return { error: `${flag} requires a value` };
      return next;
    };

    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--json") {
      out.json = true;
    } else if (arg === "--live") {
      out.live = true;
    } else if (arg === "--tier") {
      const val = takeVal("--tier");
      if (typeof val !== "string") return val;
      const num = Number(val);
      if (!Number.isInteger(num) || !VALID_TIERS.has(num)) {
        return { error: `invalid --tier "${val}" (expected 1|2|3|4|5)` };
      }
      out.tier = num as TierNumber;
    } else if (arg === "--area") {
      const val = takeVal("--area");
      if (typeof val !== "string") return val;
      const num = Number(val);
      if (!Number.isInteger(num) || !VALID_AREAS.has(num)) {
        return { error: `invalid --area "${val}" (expected 1..6)` };
      }
      out.area = num as AreaNumber;
    } else if (arg === "--feature") {
      const val = takeVal("--feature");
      if (typeof val !== "string") return val;
      if (!VALID_FEATURES.has(val)) {
        return { error: `invalid --feature "${val}"` };
      }
      out.feature = val as FeatureId;
    } else if (arg === "--wave") {
      const val = takeVal("--wave");
      if (typeof val !== "string") return val;
      if (val !== "shipped" && val !== "all") {
        return { error: `invalid --wave "${val}" (expected shipped|all)` };
      }
      out.wave = val;
    } else if (arg === "--filter") {
      const val = takeVal("--filter");
      if (typeof val !== "string") return val;
      out.filter = val;
    } else {
      return { error: `unknown option "${raw}"` };
    }
  }
  return out;
}

async function runWithTimeout(tc: E2ECase, ctx: E2ERunContext): Promise<void> {
  if (tc.liveOnly && !ctx.live) {
    throw new SkipError("liveOnly case skipped without --live");
  }
  const timeoutMs = tc.timeoutMs;
  if (!timeoutMs || timeoutMs <= 0) {
    await tc.run(ctx);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => tc.run(ctx)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Case ${tc.id} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function filterCases(
  cases: readonly E2ECase[],
  filters: {
    tier?: TierNumber;
    area?: AreaNumber;
    feature?: FeatureId;
    wave?: "shipped" | "all";
    filter?: string;
  },
): E2ECase[] {
  return cases.filter((c) => {
    if (filters.tier !== undefined && c.tier !== filters.tier) return false;
    if (filters.area !== undefined && c.area !== filters.area) return false;
    if (filters.feature !== undefined && !c.features.includes(filters.feature)) return false;
    if (filters.wave === "shipped" && c.wave !== ("shipped" satisfies WaveStatus)) return false;
    if (filters.filter !== undefined) {
      const q = filters.filter.toLowerCase();
      if (!c.id.toLowerCase().includes(q) && !c.name.toLowerCase().includes(q)) return false;
    }
    return true;
  });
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

  const allCases = await discoverCases();
  const selected = filterCases(allCases, parsed);
  const live = parsed.live || process.env.REFLEX_E2E_LIVE === "1";

  const results: E2EResult[] = [];
  for (const tc of selected) {
    const start = performance.now();
    const savedEnv = snapshotSandboxEnv();
    const { ctx, cleanupAll } = createTrackedRunContext(live);
    try {
      await runWithTimeout(tc, ctx);
      const durationMs = Math.round(performance.now() - start);
      const res: E2EResult = {
        id: tc.id,
        tier: tc.tier,
        area: tc.area,
        features: tc.features,
        wave: tc.wave,
        name: tc.name,
        status: "PASS",
        durationMs,
      };
      results.push(res);
      if (!parsed.json) {
        console.log(`[PASS] ${tc.id} (${tc.features.join(",")}/T${tc.tier}, ${durationMs}ms) — ${tc.name}`);
      }
    } catch (err) {
      const durationMs = Math.round(performance.now() - start);
      if (err instanceof SkipError) {
        const res: E2EResult = {
          id: tc.id,
          tier: tc.tier,
          area: tc.area,
          features: tc.features,
          wave: tc.wave,
          name: tc.name,
          status: "SKIP",
          durationMs,
          message: err.message,
        };
        results.push(res);
        if (!parsed.json) {
          console.log(`[SKIP] ${tc.id} (${tc.features.join(",")}/T${tc.tier}, ${durationMs}ms) — ${err.message}`);
        }
      } else {
        const message = err instanceof Error ? err.message : String(err);
        const res: E2EResult = {
          id: tc.id,
          tier: tc.tier,
          area: tc.area,
          features: tc.features,
          wave: tc.wave,
          name: tc.name,
          status: "FAIL",
          durationMs,
          message,
        };
        results.push(res);
        if (!parsed.json) {
          console.log(`[FAIL] ${tc.id} (${tc.features.join(",")}/T${tc.tier}, ${durationMs}ms) — ${tc.name}`);
          console.log(`       ${message}`);
        }
      }
    } finally {
      cleanupAll();
      restoreSandboxEnv(savedEnv);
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
