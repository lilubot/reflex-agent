import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

// Tests that need `pnpm build` output skip while dist/ is absent (ci.yml runs the suite before the build);
// REFLEX_REQUIRE_ARTIFACT=1, set after the build gate, turns that absence into a failure.
// Same convention as test/omp/flow.test.ts.
export const BUILT_CLI = join(resolve(import.meta.dir, ".."), "dist", "reflex-cli.js");

export function skipWithoutBuild(): boolean {
  return process.env.REFLEX_REQUIRE_ARTIFACT !== "1" && !existsSync(BUILT_CLI);
}
