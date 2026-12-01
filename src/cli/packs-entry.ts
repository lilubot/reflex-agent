// Extension registration for T4.3 (reflex add, reflex pack).
import { registerPackCommandsImpl } from "./pack.ts";
import type { CliRegistry } from "./registry.ts";

export function registerPackCommands(registry: CliRegistry): void {
  registerPackCommandsImpl(registry);
}
