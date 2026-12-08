// Thin backwards-compatible CLI wrapper for OpenAI Codex CLI hooks.
// Delegates to the unified hook CLI (`src/hooks/cli.ts`, which defaults to `--host codex`).
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main as runHookCli } from "../hooks/cli.ts";
import { codexHooksJson, codexPluginManifest, installedCodexScript } from "./settings.ts";

export { codexHooksJson, codexPluginManifest, installedCodexScript };

export async function main(argv: string[]): Promise<number> {
  return runHookCli(argv);
}

try {
  // When bundled into a single file, `src/hooks/cli.ts` already runs its own CLI entrypoint guard.
  // Only invoke `main` here when `src/codex/index.ts` itself is executed directly unbundled.
  const selfPath = realpathSync(fileURLToPath(import.meta.url));
  if (selfPath.endsWith(".ts") && process.argv[1] && selfPath === realpathSync(resolve(process.argv[1]))) {
    main(process.argv.slice(2)).then((code) => {
      process.exitCode = code;
    });
  }
} catch {
  // Ignore unresolvable argv[1] when imported as a module in tests.
}
