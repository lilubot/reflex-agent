// Cross-platform build script for Reflex runtime bundles, CLI, and hosts.json.
// Zero bash: uses Node builtins and Bun.build only (Windows + POSIX compatible).
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJSON, compileHosts, exportHosts } from "../src/core/hosts.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// 1. Compile data/hosts.json -> dist/hosts.json
const hostsRaw = JSON.parse(readFileSync(join(root, "data", "hosts.json"), "utf8")) as unknown;
const hostBook = compileHosts(hostsRaw);
writeFileSync(join(dist, "hosts.json"), `${canonicalJSON(exportHosts(hostBook))}\n`, "utf8");

async function buildSingle(opts: {
  entrypoint: string;
  outfile: string;
  target: "bun" | "node";
  external?: string[];
}): Promise<void> {
  const res = await Bun.build({
    entrypoints: [join(root, opts.entrypoint)],
    outdir: dist,
    naming: opts.outfile,
    target: opts.target,
    format: "esm",
    minify: true,
    ...(opts.external ? { external: opts.external } : {}),
  });
  if (!res.success) {
    throw new Error(`Bun.build failed for ${opts.entrypoint}:\n${res.logs.map((l) => l.message).join("\n")}`);
  }
}

// 2. Standalone single-file extension bundles (copied individually into ~/.pi, ~/.omp)
await Promise.all([
  buildSingle({
    entrypoint: "src/omp/index.ts",
    outfile: "reflex.js",
    target: "bun",
    external: ["@oh-my-pi/*"],
  }),
  buildSingle({
    entrypoint: "src/pi/index.ts",
    outfile: "reflex-pi.js",
    target: "node",
    external: ["@earendil-works/*", "@mariozechner/*"],
  }),
]);

// 3. 5-way split Node ESM pass (reflex-cli.js, reflex-report.js, reflex-cc.js, reflex-hook.js, reflex-openclaw.js + shared chunk-*.js)
const SPLIT_TARGETS: Record<string, string> = {
  "src/cli/main.ts": "reflex-cli.js",
  "src/loop/report.ts": "reflex-report.js",
  "src/claude-code/main.ts": "reflex-cc.js",
  "src/hooks/cli.ts": "reflex-hook.js",
  "src/openclaw/index.ts": "reflex-openclaw.js",
};
const splitRes = await Bun.build({
  entrypoints: Object.keys(SPLIT_TARGETS).map((p) => join(root, p)),
  outdir: dist,
  naming: {
    entry: "[name]-[hash].js",
    chunk: "chunk-[hash].js",
  },
  target: "node",
  format: "esm",
  minify: true,
  splitting: true,
  metafile: true,
});
if (!splitRes.success) {
  throw new Error(`Bun.build split failed:\n${splitRes.logs.map((l) => l.message).join("\n")}`);
}

const outputs = splitRes.metafile?.outputs;
if (!outputs) {
  throw new Error("Bun.build split did not return a metafile");
}

const renamed = new Set<string>();
for (const [outRel, meta] of Object.entries(outputs)) {
  const entry = meta.entryPoint?.replaceAll("\\", "/");
  if (!entry) continue;
  const targetName = SPLIT_TARGETS[entry];
  if (!targetName) continue;
  const srcOut = existsSync(resolve(dist, outRel)) ? resolve(dist, outRel) : resolve(root, outRel);
  renameSync(srcOut, join(dist, targetName));
  renamed.add(entry);
}
for (const entry of Object.keys(SPLIT_TARGETS)) {
  if (!renamed.has(entry)) {
    throw new Error(`Bun.build split did not emit expected entrypoint: ${entry}`);
  }
}

const cliOut = join(dist, "reflex-cli.js");

// Ensure #!/usr/bin/env node\n at byte 0 of dist/reflex-cli.js ONLY and executable bit on POSIX.
const cliText = readFileSync(cliOut, "utf8");
if (!cliText.startsWith("#!/usr/bin/env node\n")) {
  writeFileSync(cliOut, `#!/usr/bin/env node\n${cliText}`, "utf8");
}
try {
  chmodSync(cliOut, 0o755);
} catch {
  // chmod is a no-op on Windows.
}
