// `reflex flow graph <flow.md>` — verify E1-E7 and emit a Mermaid state diagram or flowchart.
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { buildFlowGraph, type FlowGraphFormat } from "../core/graph.ts";
import { inspectFlow, isFlowFile } from "../core/index.ts";
import { readBounded } from "../core/load.ts";
import type { Flow, ReflexScope } from "../types.ts";
import { resolveReflexHome } from "./project.ts";
import { CliError, emitJson, type CliOptionSpec, type CliRegistry } from "./registry.ts";

const SKIP_DOC_FILES = new Set(["skill.md", "readme.md"]);

const GRAPH_OPTIONS: readonly CliOptionSpec[] = [
 { name: "scope", type: "string", valueName: "<scope>", choices: ["project", "user", "pack"] as const, description: "Force flow scope instead of auto-detecting." },
 { name: "format", type: "string", valueName: "<fmt>", choices: ["stateDiagram-v2", "stateDiagram", "flowchart"] as const, description: "Mermaid diagram format (default: stateDiagram-v2)." },
 { name: "home", type: "string", valueName: "<dir>", description: "Reflex home directory for resolving ambient pack/user flows." },
];

function collectMdFiles(dir: string): string[] {
 if (!existsSync(dir)) return [];
 let entries;
 try {
  entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
 } catch {
  return [];
 }
 const out: string[] = [];
 for (const entry of entries) {
  if (!entry.isFile() && !entry.isSymbolicLink()) continue;
  if (!entry.name.toLowerCase().endsWith(".md")) continue;
  if (SKIP_DOC_FILES.has(entry.name.toLowerCase())) continue;
  out.push(join(dir, entry.name));
 }
 return out;
}

function isUnder(filePath: string, dirPath: string): boolean {
 const rel = relative(resolve(dirPath), resolve(filePath));
 return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function inferFlowScope(absPath: string, text: string, home: string, explicit?: ReflexScope): ReflexScope {
 if (explicit) return explicit;
 const dir = dirname(absPath);
 if (isUnder(absPath, join(home, "packs")) || existsSync(join(dir, "pack.json")) || /^\s*run:\s*pack\//m.test(text)) {
  return "pack";
 }
 if (isUnder(absPath, home) || /^\s*run:\s*user\//m.test(text)) {
  return "user";
 }
 if (basename(dir) === ".reflex") return "project";
 return "project";
}

function loadFlowFromFile(filePath: string, scope: ReflexScope): Flow | undefined {
 const read = readBounded(filePath);
 if (!read.content) return undefined;
 const text = read.content.toString("utf8");
 if (!isFlowFile(text)) return undefined;
 const parsed = inspectFlow(text, filePath, scope, true);
 return "message" in parsed ? undefined : parsed.flow;
}

function loadAmbientInventory(absPath: string, scope: ReflexScope, home: string): Flow[] {
 const flows: Flow[] = [];
 const seenPaths = new Set<string>();
 const addFlow = (file: string, fScope: ReflexScope) => {
  const abs = resolve(file);
  if (seenPaths.has(abs)) return;
  seenPaths.add(abs);
  const f = loadFlowFromFile(abs, fScope);
  if (f) flows.push(f);
 };

 // 1. User flows under <home>/*.md
 for (const file of collectMdFiles(home)) {
  addFlow(file, "user");
 }

 // 2. Pack flows under <home>/packs/*/*.md
 const homePacks = join(home, "packs");
 if (existsSync(homePacks)) {
  try {
   for (const entry of readdirSync(homePacks, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    for (const file of collectMdFiles(join(homePacks, entry.name))) {
     addFlow(file, "pack");
    }
   }
  } catch {
   // ignore unreadable packs dir
  }
 }

 // 3. Sibling flows in the target file's directory
 const targetDir = dirname(absPath);
 for (const file of collectMdFiles(targetDir)) {
  addFlow(file, scope);
 }

 // 4. If target is inside a pack directory with pack.json (e.g. repo packs/ship-director/), also scan sibling pack dirs
 if (scope === "pack" && existsSync(join(targetDir, "pack.json"))) {
  const parentPacks = dirname(targetDir);
  if (resolve(parentPacks) !== resolve(homePacks) && existsSync(parentPacks)) {
   try {
    for (const entry of readdirSync(parentPacks, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
     if (!entry.isDirectory()) continue;
     const packDir = join(parentPacks, entry.name);
     if (!existsSync(join(packDir, "pack.json"))) continue;
     for (const file of collectMdFiles(packDir)) {
      addFlow(file, "pack");
     }
    }
   } catch {
    // ignore
   }
  }
 }

 return flows;
}

export function registerGraphCommand(registry: CliRegistry): void {
 registry.register({
  name: "flow graph",
  summary: "Verify a flow (E1-E7) and output a Mermaid state diagram or flowchart",
  usage: "reflex flow graph <flow.md> [--scope project|user|pack] [--format stateDiagram-v2|flowchart] [--home <dir>] [--json]",
  options: GRAPH_OPTIONS,
  examples: [
   "reflex flow graph .reflex/release-flow.md",
   "reflex flow graph ~/.reflex/packs/ship-director/ship-director.md --json",
   "reflex flow graph packs/tdd-rail/tdd-rail.md --format flowchart",
  ],
  run(args, io) {
   if (args.positionals.length === 0) {
    throw new CliError(2, {
     code: "MISSING_ARGUMENT",
     message: "Missing <flow.md> path",
     hint: "Usage: reflex flow graph <flow.md> [--format stateDiagram-v2|flowchart] [--json]",
    });
   }
   if (args.positionals.length > 1) {
    throw new CliError(2, {
     code: "TOO_MANY_ARGUMENTS",
     message: `Unexpected positional argument "${args.positionals[1]}"`,
     hint: "Pass a single <flow.md> file path.",
    });
   }

   const absPath = resolve(io.cwd, args.positionals[0]!);
   if (!existsSync(absPath) || statSync(absPath).isDirectory()) {
    throw new CliError(1, {
     code: "NOT_FOUND",
     file: absPath,
     message: `Flow file not found: ${absPath}`,
    });
   }

   const read = readBounded(absPath);
   if (read.err || !read.content) {
    throw new CliError(1, {
     code: "READ_ERROR",
     file: absPath,
     message: read.err ?? `Failed to read flow file: ${absPath}`,
    });
   }
   const text = read.content.toString("utf8");
   if (!isFlowFile(text)) {
    throw new CliError(1, {
     code: "NOT_A_FLOW",
     file: absPath,
     message: `File is not a Reflex flow (missing flow: frontmatter): ${absPath}`,
    });
   }

   const home = args.getString("home") ? resolve(io.cwd, args.getString("home")!) : resolveReflexHome(io.env);
   const explicitScope = args.getString("scope") as ReflexScope | undefined;
   const scope = inferFlowScope(absPath, text, home, explicitScope);
   const parsed = inspectFlow(text, absPath, scope, true);
   if ("message" in parsed) {
    throw new CliError(1, {
     code: "FLOW_PARSE_ERROR",
     file: absPath,
     message: parsed.message,
    });
   }

   const rawFormat = args.getString("format") ?? "stateDiagram-v2";
   const format: FlowGraphFormat = rawFormat === "flowchart" ? "flowchart" : "stateDiagram-v2";

   const ambient = loadAmbientInventory(absPath, scope, home);
   const targetKey = `${parsed.flow.scope}/${parsed.flow.id}`;
   const inventory = [parsed.flow, ...ambient.filter((f) => `${f.scope}/${f.id}` !== targetKey)];
   const result = buildFlowGraph(parsed.flow, { inventory, format });

   const flowMeta = {
    id: parsed.flow.id,
    scope: parsed.flow.scope,
    key: targetKey,
    path: absPath,
    state: parsed.flow.state,
   };

   if (result.check.errors.length > 0) {
    const errors = result.check.errors.map((e) => ({
     code: e.code,
     file: absPath,
     message: e.message,
    }));
    if (args.json) {
     io.stdout(
      `${JSON.stringify(
       {
        ok: false,
        exitCode: 1,
        flow: flowMeta,
        format,
        mermaid: result.mermaid,
        check: result.check,
        graph: result.graph,
        errors,
       },
       null,
       2,
      )}\n`,
     );
    } else {
     io.stdout(result.mermaid);
     for (const err of result.check.errors) {
      io.stderr(`reflex flow graph: [${err.code}] ${err.message}\n`);
     }
    }
    return 1;
   }

   if (args.json) {
    emitJson(io, {
     flow: flowMeta,
     format,
     mermaid: result.mermaid,
     check: result.check,
     graph: result.graph,
    });
    return 0;
   }

   io.stdout(result.mermaid);
   return 0;
  },
 });
}
