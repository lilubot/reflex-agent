#!/usr/bin/env node
// Unified Reflex CLI entrypoint (Node & Bun compatible, zero runtime deps).
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REFLEX_VERSION } from "../core/pack-manifest.ts";
import { registerBundleCommands } from "./bundle.ts";
import { registerCoreCommands } from "./commands.ts";
import { registerInitCommand } from "./init.ts";
import { registerPackCommands } from "./packs-entry.ts";
import { CliRegistry, type CliIO } from "./registry.ts";
import { registerWedgeCommands } from "./wedge.ts";

export { REFLEX_VERSION };

export function createCliRegistry(): CliRegistry {
  const registry = new CliRegistry(REFLEX_VERSION);
  registerInitCommand(registry);
  registerCoreCommands(registry);
  registerWedgeCommands(registry);
  registerPackCommands(registry);
  registerBundleCommands(registry);
  return registry;
}

export async function runCliMain(
  argv: readonly string[],
  io: CliIO = {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    cwd: process.cwd(),
    env: process.env,
    stdinIsTTY: process.stdin.isTTY === true,
  },
): Promise<number> {
  const registry = createCliRegistry();
  return registry.run(argv, io);
}

try {
  if (
    process.argv[1] &&
    realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
  ) {
    runCliMain(process.argv.slice(2)).then((code) => {
      process.exitCode = code;
    });
  }
} catch {
  // Ignore unresolvable argv[1] when imported as a module in tests.
}
