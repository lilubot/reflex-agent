// Registers Viral Wedge commands (T4.2): compile, tune, flow graph, trace.
import { registerCompileCommand } from "./compile.ts";
import { registerGraphCommand } from "./graph.ts";
import type { CliRegistry } from "./registry.ts";
import { registerTraceCommand } from "./trace.ts";
import { registerTuneCommand } from "./tune.ts";

export function registerWedgeCommands(registry: CliRegistry): void {
 registerCompileCommand(registry);
 registerTuneCommand(registry);
 registerGraphCommand(registry);
 registerTraceCommand(registry);
}
