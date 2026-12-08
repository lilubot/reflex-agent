// Generic plug-and-play Reflex Agent Bundle builder, verifier, and inspector.
// Zero runtime dependencies: Node builtins and in-repo modules only.
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { buildReflexHooks, parseClaudeSettings } from "../claude-code/settings.ts";
import { compileSkill } from "../compile/compile.ts";
import { loadReflexes, parseProfiles, projectKey, REFLEX_VERSION } from "../core/index.ts";
import { parseStrictJSON } from "../core/json.ts";
import { assertSafeDir, assertSafeFile, atomicWriteBytes, ConfigFsError } from "../hooks/config-fs.ts";
import { CODEX_HOOK_EVENTS } from "../hooks/constants.ts";
import {
  type AgentBundleManifest,
  type BundleHostName,
  type BundleLockV1,
  normalizeRelPosix,
  parseAgentBundleManifest,
  parseBundleLock,
} from "./manifest.ts";

export interface BundleIssue {
  readonly code: string;
  readonly file?: string;
  readonly message: string;
  readonly hint?: string;
}

export class BundleError extends Error {
  readonly exitCode: 1 | 2;
  readonly issues: readonly BundleIssue[];

  constructor(exitCode: 1 | 2, issues: BundleIssue | readonly BundleIssue[]) {
    const list = Array.isArray(issues) ? issues : [issues];
    super(list[0]?.message ?? "Bundle operation failed");
    this.name = "BundleError";
    this.exitCode = exitCode;
    this.issues = list;
  }
}

export interface BuildBundleOptions {
  /** Directory containing `agent.json` or path to `agent.json`. */
  readonly source: string;
  /** Output directory for the self-contained drop-in agent folder. */
  readonly outDir: string;
  /** Path to Reflex's built `dist/` directory containing runtime bundles. */
  readonly distDir: string;
  /** Optional host override list (overrides `manifest.hosts`). */
  readonly hosts?: readonly BundleHostName[];
  /** Allow building into an existing non-empty output directory (replaces bundle-owned files). */
  readonly force?: boolean;
  /** Validate and return the planned bundle without writing files. */
  readonly dryRun?: boolean;
  /** OS home override for `~/` resolution in profiles.json (tests). */
  readonly userHome?: string;
}

export interface BuildBundleResult {
  readonly name: string;
  readonly displayName: string;
  readonly outDir: string;
  readonly reflexHome: string;
  readonly dryRun: boolean;
  readonly defaultKind?: string;
  readonly hosts: readonly BundleHostName[];
  readonly packs: readonly string[];
  readonly skills: readonly string[];
  readonly rulesCount: number;
  readonly flowsCount: number;
  readonly filesWritten: readonly string[];
}

export interface VerifyBundleResult {
  readonly ok: boolean;
  readonly dir: string;
  readonly name?: string;
  readonly displayName?: string;
  readonly defaultKind?: string;
  readonly hosts: readonly BundleHostName[];
  readonly packs: readonly string[];
  readonly skills: readonly string[];
  readonly rulesCount: number;
  readonly flowsCount: number;
  readonly issues: readonly BundleIssue[];
}

export interface InspectBundleResult {
  readonly dir: string;
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly reflexVersion: string;
  readonly defaultKind?: string;
  readonly hosts: readonly BundleHostName[];
  readonly roles: readonly {
    readonly kind: string;
    readonly writeRoots?: readonly string[];
    readonly packs?: readonly string[];
    readonly flows?: readonly string[];
  }[];
  readonly packs: readonly {
    readonly name: string;
    readonly version?: string;
    readonly description?: string;
    readonly pairsWithSkill?: string;
    readonly files: number;
  }[];
  readonly skills: readonly string[];
  readonly agents: readonly string[];
  readonly tools: readonly string[];
  readonly rulesCount: number;
  readonly flowsCount: number;
}

const BUNDLE_HOME_REL = ".reflex-home";
const LOCK_REL = `${BUNDLE_HOME_REL}/bundle-manifest.json`;

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function isPathEqualOrInside(parentResolved: string, childResolved: string): boolean {
  const rel = relative(parentResolved, childResolved);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(/[\\/]/)[0] !== "..";
}

function resolvePathWithRealAncestor(targetPath: string): string {
  let cur = resolve(targetPath);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  const base = existsSync(cur) ? realpathSync(cur) : cur;
  return tail.length > 0 ? join(base, ...tail) : base;
}

function pathsCollide(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function assertSafeDirOrBundleError(dirPath: string): void {
  try {
    assertSafeDir(dirPath);
  } catch (err) {
    if (err instanceof ConfigFsError) {
      throw new BundleError(1, { code: err.code, file: err.path, message: err.message });
    }
    throw err;
  }
}

function assertSafeFileOrBundleError(filePath: string): void {
  try {
    assertSafeFile(filePath);
  } catch (err) {
    if (err instanceof ConfigFsError) {
      throw new BundleError(1, { code: err.code, file: err.path, message: err.message });
    }
    throw err;
  }
}

function assertSourceParentsSafe(targetPath: string, sourceDir: string, sourceRootReal: string, label: string): void {
  const rel = relative(sourceDir, targetPath);
  if (rel === "") return;
  if (isAbsolute(rel) || rel.split(/[\\/]/)[0] === "..") {
    throw new BundleError(1, {
      code: "SOURCE_PATH_ESCAPE",
      file: targetPath,
      message: `${label} resolves outside blueprint source root: ${targetPath}`,
    });
  }
  const segments = rel.split(/[\\/]/);
  let cur = sourceDir;
  for (let i = 0; i < segments.length - 1; i++) {
    cur = join(cur, segments[i]!);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new BundleError(1, {
        code: "INVALID_SOURCE_DIR",
        file: cur,
        message: `Failed to inspect parent directory for ${label}: ${cur}`,
      });
    }
    if (st.isSymbolicLink()) {
      throw new BundleError(1, {
        code: "SYMLINK_REFUSED",
        file: cur,
        message: `Refusing symlinked parent directory for ${label}: ${cur}`,
      });
    }
    if (!st.isDirectory()) {
      throw new BundleError(1, {
        code: "INVALID_SOURCE_DIR",
        file: cur,
        message: `Expected regular directory for ${label}: ${cur}`,
      });
    }
    if (!isPathEqualOrInside(sourceRootReal, realpathSync(cur))) {
      throw new BundleError(1, {
        code: "SOURCE_PATH_ESCAPE",
        file: cur,
        message: `${label} parent resolves outside blueprint source root: ${cur}`,
      });
    }
  }
}

function assertRegularSourceFile(filePath: string, label: string, sourceDir: string, sourceRootReal: string): void {
  assertSourceParentsSafe(filePath, sourceDir, sourceRootReal, label);
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    throw new BundleError(1, {
      code: "MISSING_SOURCE_FILE",
      file: filePath,
      message: `${label} not found: ${filePath}`,
    });
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new BundleError(1, {
      code: "INVALID_SOURCE_FILE",
      file: filePath,
      message: `${label} must be a regular file (symlinks refused): ${filePath}`,
    });
  }
  if (!isPathEqualOrInside(sourceRootReal, realpathSync(filePath))) {
    throw new BundleError(1, {
      code: "SOURCE_PATH_ESCAPE",
      file: filePath,
      message: `${label} resolves outside blueprint source root: ${filePath}`,
    });
  }
}

function assertRegularSourceDir(dirPath: string, label: string, sourceDir: string, sourceRootReal: string): void {
  assertSourceParentsSafe(dirPath, sourceDir, sourceRootReal, label);
  let st;
  try {
    st = lstatSync(dirPath);
  } catch {
    throw new BundleError(1, {
      code: "MISSING_SOURCE_DIR",
      file: dirPath,
      message: `${label} directory not found: ${dirPath}`,
    });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new BundleError(1, {
      code: "INVALID_SOURCE_DIR",
      file: dirPath,
      message: `${label} must be a regular directory (symlinks refused): ${dirPath}`,
    });
  }
  if (!isPathEqualOrInside(sourceRootReal, realpathSync(dirPath))) {
    throw new BundleError(1, {
      code: "SOURCE_PATH_ESCAPE",
      file: dirPath,
      message: `${label} resolves outside blueprint source root: ${dirPath}`,
    });
  }
}

function validatePackDirectory(srcPackDir: string, sourceDir: string, sourceRootReal: string, label: string): void {
  assertRegularSourceDir(srcPackDir, label, sourceDir, sourceRootReal);
  const entries = readdirSync(srcPackDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const srcPath = join(srcPackDir, entry.name);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw new BundleError(1, {
        code: "SYMLINK_REFUSED",
        file: srcPath,
        message: `Refusing symlink inside pack directory: ${srcPath}`,
      });
    }
    if (st.isDirectory()) {
      validatePackDirectory(srcPath, sourceDir, sourceRootReal, label);
    } else if (st.isFile()) {
      if (!isPathEqualOrInside(sourceRootReal, realpathSync(srcPath))) {
        throw new BundleError(1, {
          code: "SOURCE_PATH_ESCAPE",
          file: srcPath,
          message: `Pack file resolves outside blueprint source root: ${srcPath}`,
        });
      }
    } else {
      throw new BundleError(1, {
        code: "INVALID_SOURCE_FILE",
        file: srcPath,
        message: `Pack entry must be a regular file or directory: ${srcPath}`,
      });
    }
  }
}

function assertSafeOutputTarget(rootDir: string, rootReal: string, relPosix: string, expectKind: "file" | "dir"): void {
  const segments = relPosix.split("/");
  const dirCount = expectKind === "dir" ? segments.length : segments.length - 1;
  let cur = rootDir;
  for (let i = 0; i < dirCount; i++) {
    cur = join(cur, segments[i]!);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new BundleError(1, {
        code: "READ_ERROR",
        file: cur,
        message: `Failed to inspect output directory ${cur}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new BundleError(1, {
        code: "SYMLINK_REFUSED",
        file: cur,
        message: st.isSymbolicLink()
          ? `Refusing symlinked directory under output: ${cur}`
          : `Expected directory under output (found non-directory): ${cur}`,
      });
    }
    if (!isPathEqualOrInside(rootReal, realpathSync(cur))) {
      throw new BundleError(1, {
        code: "OUTPUT_PATH_ESCAPE",
        file: cur,
        message: `Output directory resolves outside output root: ${cur}`,
      });
    }
  }
  if (expectKind === "file") {
    const dest = join(rootDir, ...segments);
    assertSafeFileOrBundleError(dest);
  }
}

function ensureSafeOutputDir(
  rootDir: string,
  rootReal: string,
  relSegments: readonly string[],
  createdDirs?: string[],
): string {
  let cur = rootDir;
  for (const seg of relSegments) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        mkdirSync(cur);
        createdDirs?.push(cur);
        if (!isPathEqualOrInside(rootReal, realpathSync(cur))) {
          throw new BundleError(1, {
            code: "OUTPUT_PATH_ESCAPE",
            file: cur,
            message: `Output directory resolves outside output root: ${cur}`,
          });
        }
        continue;
      }
      throw new BundleError(1, {
        code: "READ_ERROR",
        file: cur,
        message: `Failed to inspect output directory ${cur}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new BundleError(1, {
        code: "SYMLINK_REFUSED",
        file: cur,
        message: st.isSymbolicLink()
          ? `Refusing symlinked directory under output: ${cur}`
          : `Expected directory under output (found non-directory): ${cur}`,
      });
    }
    if (!isPathEqualOrInside(rootReal, realpathSync(cur))) {
      throw new BundleError(1, {
        code: "OUTPUT_PATH_ESCAPE",
        file: cur,
        message: `Output directory resolves outside output root: ${cur}`,
      });
    }
  }
  return cur;
}

type ContainedFileCheck =
  | { readonly status: "ok"; readonly abs: string }
  | { readonly status: "missing"; readonly abs: string }
  | { readonly status: "symlink"; readonly abs: string; readonly badPath: string; readonly message: string }
  | { readonly status: "non_regular"; readonly abs: string; readonly badPath: string; readonly message: string }
  | { readonly status: "error"; readonly abs: string; readonly message: string };

function inspectContainedBundleFile(outDir: string, outRootReal: string, relPosix: string): ContainedFileCheck {
  const parts = relPosix.split("/");
  const abs = join(outDir, ...parts);
  let cur = outDir;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing", abs };
      return {
        status: "error",
        abs,
        message: `Failed to inspect parent of ${relPosix}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (st.isSymbolicLink()) {
      return {
        status: "symlink",
        abs,
        badPath: cur,
        message: `Bundled file has symlinked parent directory: ${relPosix}`,
      };
    }
    if (!st.isDirectory()) {
      return {
        status: "non_regular",
        abs,
        badPath: cur,
        message: `Bundled file parent is not a directory: ${relPosix}`,
      };
    }
    let realCur: string;
    try {
      realCur = realpathSync(cur);
    } catch (err) {
      return {
        status: "error",
        abs,
        message: `Failed to resolve parent of ${relPosix}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!isPathEqualOrInside(outRootReal, realCur)) {
      return {
        status: "symlink",
        abs,
        badPath: cur,
        message: `Bundled file parent resolves outside bundle root: ${relPosix}`,
      };
    }
  }

  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing", abs };
    return {
      status: "error",
      abs,
      message: `Failed to inspect bundled file ${relPosix}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (st.isSymbolicLink()) {
    return { status: "symlink", abs, badPath: abs, message: `Bundled file is not a regular file: ${relPosix}` };
  }
  if (!st.isFile()) {
    return { status: "non_regular", abs, badPath: abs, message: `Bundled file is not a regular file: ${relPosix}` };
  }
  let realLeaf: string;
  try {
    realLeaf = realpathSync(abs);
  } catch (err) {
    return {
      status: "error",
      abs,
      message: `Failed to resolve bundled file ${relPosix}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isPathEqualOrInside(outRootReal, realLeaf)) {
    return {
      status: "symlink",
      abs,
      badPath: abs,
      message: `Bundled file resolves outside bundle root: ${relPosix}`,
    };
  }
  return { status: "ok", abs };
}

function pruneEmptyDirsUpTo(dirPath: string, stopAt: string, removedDirs: string[]): void {
  let cur = dirPath;
  while (cur !== stopAt && isPathEqualOrInside(stopAt, cur)) {
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      break;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) break;
    let entries: string[];
    try {
      entries = readdirSync(cur);
    } catch {
      break;
    }
    if (entries.length > 0) break;
    try {
      rmdirSync(cur);
      removedDirs.push(cur);
    } catch {
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function resolveManifestInput(source: string): { sourceDir: string; manifestPath: string } {
  const abs = resolve(source);
  if (!existsSync(abs)) {
    throw new BundleError(1, {
      code: "MISSING_MANIFEST",
      file: abs,
      message: `Agent bundle source not found: ${abs}`,
    });
  }
  const st = lstatSync(abs);
  if (st.isSymbolicLink()) {
    throw new BundleError(1, {
      code: "SYMLINK_REFUSED",
      file: abs,
      message: `Refusing symlinked bundle source: ${abs}`,
    });
  }
  if (st.isDirectory()) {
    const manifestPath = join(abs, "agent.json");
    assertRegularSourceFile(manifestPath, "agent.json", abs, realpathSync(abs));
    return { sourceDir: abs, manifestPath };
  }
  if (!st.isFile()) {
    throw new BundleError(1, {
      code: "INVALID_SOURCE_FILE",
      file: abs,
      message: `agent.json must be a regular file (symlinks refused): ${abs}`,
    });
  }
  return { sourceDir: dirname(abs), manifestPath: abs };
}

function shellSingleQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function buildPortableHookCommand(
  runtimeRelPosix: string,
  host: "codex" | "antigravity" | "hermes",
  event: string,
  kind?: string,
): string {
  const parts = [
    "node",
    shellSingleQuote(runtimeRelPosix),
    "--host",
    host,
    "--home",
    shellSingleQuote(BUNDLE_HOME_REL),
  ];
  if (kind) parts.push("--kind", shellSingleQuote(kind));
  parts.push("hook", event);
  return parts.join(" ");
}

function renderCodexPortableHooks(kind?: string): string {
  const scriptRel = `${BUNDLE_HOME_REL}/runtime/reflex-hook.js`;
  const hooks: Record<string, unknown> = {};
  for (const event of CODEX_HOOK_EVENTS) {
    hooks[event] = [
      {
        hooks: [
          {
            type: "command",
            command: buildPortableHookCommand(scriptRel, "codex", event, kind),
            timeout: 10,
          },
        ],
      },
    ];
  }
  return `${JSON.stringify({ hooks }, null, 2)}\n`;
}

function renderAntigravityPortablePlugin(kind?: string): { pluginJson: string; hooksJson: string } {
  const scriptRel = `${BUNDLE_HOME_REL}/runtime/reflex-hook.js`;
  const events = ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "PostInvocation", "Stop"] as const;
  const matcherEvents = new Set(["PreToolUse", "PostToolUse"]);
  const reflexHooks: Record<string, unknown> = {};
  for (const event of events) {
    const entry = {
      type: "command",
      command: buildPortableHookCommand(scriptRel, "antigravity", event, kind),
      timeout: 10,
    };
    reflexHooks[event] = [matcherEvents.has(event) ? { matcher: "*", hooks: [entry] } : { hooks: [entry] }];
  }
  const pluginJson = `${JSON.stringify(
    {
      $schema: "https://antigravity.google/schemas/v1/plugin.json",
      name: "reflex",
      displayName: "Reflex",
      version: REFLEX_VERSION,
      description: "Reflex portable agent bundle runtime hooks.",
    },
    null,
    2,
  )}\n`;
  const hooksJson = `${JSON.stringify({ reflex: reflexHooks }, null, 2)}\n`;
  return { pluginJson, hooksJson };
}

function renderHermesPortablePlugin(kind?: string): { pluginYaml: string; initPy: string } {
  const pluginYaml = [
    "manifest_version: 2",
    "name: reflex",
    `version: "${REFLEX_VERSION}"`,
    "kind: standalone",
    'description: "Reflex portable agent bundle runtime hooks."',
    "provides_hooks:",
    "  - on_session_start",
    "  - pre_llm_call",
    "  - pre_tool_call",
    "  - post_tool_call",
    "  - post_llm_call",
    "  - on_session_end",
    "",
  ].join("\n");
  const kindArgs = kind ? `, "--kind", ${JSON.stringify(kind)}` : "";
  const initPy = [
    '"""Reflex portable agent bundle bridge for Hermes Agent."""',
    "import json",
    "import os",
    "import shutil",
    "import subprocess",
    "",
    'HOOK_SCRIPT = os.path.join(".reflex-home", "runtime", "reflex-hook.js")',
    "",
    "def _run(event, payload):",
    "    node = os.environ.get('REFLEX_NODE') or shutil.which('node')",
    "    script = os.environ.get('REFLEX_HOOK_SCRIPT') or HOOK_SCRIPT",
    "    if not node or not os.path.isfile(script):",
    "        return None",
    "    try:",
    `        cmd = [node, script, "--host", "hermes", "--home", ".reflex-home"${kindArgs}, "hook", event]`,
    "        proc = subprocess.run(cmd, input=json.dumps(payload or {}), text=True, capture_output=True, timeout=10)",
    "        if proc.returncode == 0 and proc.stdout.strip():",
    "            return json.loads(proc.stdout)",
    "    except Exception:",
    "        return None",
    "    return None",
    "",
    "def register(ctx):",
    "    for ev in ('on_session_start', 'pre_llm_call', 'pre_tool_call', 'post_tool_call', 'post_llm_call', 'on_session_end'):",
    "        ctx.register_hook(ev, lambda payload=None, _ev=ev: _run(_ev, payload))",
    "",
  ].join("\n");
  return { pluginYaml, initPy };
}

function renderOpenClawPortablePlugin(kind?: string): { pluginJson: string; packageJson: string; indexJs: string } {
  const pluginJson = `${JSON.stringify(
    {
      id: "reflex",
      name: "Reflex",
      version: REFLEX_VERSION,
      description: "Reflex portable agent bundle runtime hooks.",
      configSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          home: { type: "string", description: "Optional REFLEX_HOME override." },
          kind: { type: "string", description: "Optional default role kind override." },
        },
      },
    },
    null,
    2,
  )}\n`;
  const packageJson = `${JSON.stringify(
    {
      name: "reflex-openclaw-bundle",
      version: REFLEX_VERSION,
      private: true,
      type: "module",
      main: "./index.js",
      openclaw: { extensions: ["./index.js"] },
    },
    null,
    2,
  )}\n`;
  const kindLine = kind ? `, kind: ${JSON.stringify(kind)}` : "";
  const indexJs = [
    'import { dirname, resolve } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'import { createOpenClawPlugin } from "../../../.reflex-home/runtime/reflex-openclaw.js";',
    'const bundleRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");',
    `const plugin = createOpenClawPlugin({ home: resolve(bundleRoot, ".reflex-home")${kindLine} });`,
    "export const register = plugin.register;",
    "export const activate = plugin.activate;",
    "export default plugin;",
    "",
  ].join("\n");
  return { pluginJson, packageJson, indexJs };
}

function extractSubagentRoleName(filePath: string, content: string): string {
  const norm = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const fm = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(norm);
  if (fm) {
    for (const line of fm[1]!.split("\n")) {
      const m = /^name\s*:\s*([^\s#]+)/.exec(line.trim());
      if (m?.[1]) return m[1].trim().replace(/^['"]|['"]$/g, "");
    }
  }
  const stem = basename(filePath).replace(/\.md$/i, "");
  return stem;
}

function renderClaudeMarkdown(opts: {
  manifest: AgentBundleManifest;
  personaText?: string;
  roleNames: readonly string[];
  packNames: readonly string[];
  installedSkills: readonly { readonly id: string; readonly paths: readonly string[] }[];
  toolPaths: readonly string[];
}): string {
  const { manifest, personaText, roleNames, packNames, installedSkills, toolPaths } = opts;
  const sections: string[] = [];
  if (personaText && personaText.trim().length > 0) {
    sections.push(personaText.trim());
  } else {
    sections.push(`# ${manifest.displayName}\n\n${manifest.description || "Pre-configured Reflex specialist agent."}`);
  }

  const lines: string[] = [
    "---",
    "",
    "## Reflex Agent Bundle Manifest",
    "",
    `- **Agent ID:** \`${manifest.name}\``,
    `- **Display Name:** ${manifest.displayName}`,
    ...(manifest.defaultKind ? [`- **Default Role (\`kind\`):** \`${manifest.defaultKind}\` (override at launch with \`REFLEX_KIND=<role>\`)`] : []),
    `- **Reflex Home:** \`.reflex-home/\` (bundled, self-contained, zero external install required)`,
  ];

  if (roleNames.length > 0) {
    lines.push("", "### Roles (`profiles.json`)");
    for (const role of roleNames) {
      const marker = role === manifest.defaultKind ? " *(default)*" : "";
      lines.push(`- \`${role}\`${marker}`);
    }
  }

  if (installedSkills.length > 0) {
    lines.push("", "### Bundled Skills");
    for (const skill of installedSkills) {
      const pathList = skill.paths.map((p) => `\`${p}\``).join(", ");
      lines.push(`- \`${skill.id}\` — ${pathList}`);
    }
  }

  if (packNames.length > 0) {
    lines.push("", "### Bundled Reflex Packs");
    for (const p of packNames) {
      lines.push(`- \`${p}\` — \`.reflex-home/packs/${p}/\``);
    }
  }

  if (toolPaths.length > 0) {
    lines.push("", "### Local Tools");
    for (const t of toolPaths) {
      lines.push(`- \`${t}\``);
    }
  }

  sections.push(lines.join("\n"));
  return `${sections.join("\n\n")}\n`;
}

interface HostRequiredFiles {
  readonly runtime: readonly string[];
  readonly config: readonly { readonly rel: string; readonly kind: "claude-settings" | "json" | "raw" }[];
}

function requiredFilesForHosts(hosts: readonly BundleHostName[]): HostRequiredFiles {
  const runtime = new Set<string>();
  const config: Array<{ rel: string; kind: "claude-settings" | "json" | "raw" }> = [];
  if (hosts.length > 0) {
    runtime.add(`${BUNDLE_HOME_REL}/runtime/package.json`);
  }
  for (const host of hosts) {
    if (host === "claude-code") {
      runtime.add(`${BUNDLE_HOME_REL}/runtime/reflex-cc.js`);
      config.push({ rel: ".claude/settings.json", kind: "claude-settings" });
    } else if (host === "codex") {
      runtime.add(`${BUNDLE_HOME_REL}/runtime/reflex-hook.js`);
      config.push({ rel: ".codex/hooks.json", kind: "json" });
    } else if (host === "antigravity") {
      runtime.add(`${BUNDLE_HOME_REL}/runtime/reflex-hook.js`);
      config.push({ rel: ".agents/plugins/reflex/plugin.json", kind: "json" });
      config.push({ rel: ".agents/plugins/reflex/hooks.json", kind: "json" });
    } else if (host === "hermes") {
      runtime.add(`${BUNDLE_HOME_REL}/runtime/reflex-hook.js`);
      config.push({ rel: ".hermes/plugins/reflex/plugin.yaml", kind: "raw" });
      config.push({ rel: ".hermes/plugins/reflex/__init__.py", kind: "raw" });
    } else if (host === "openclaw") {
      runtime.add(`${BUNDLE_HOME_REL}/runtime/reflex-openclaw.js`);
      config.push({ rel: ".openclaw/extensions/reflex/openclaw.plugin.json", kind: "json" });
      config.push({ rel: ".openclaw/extensions/reflex/package.json", kind: "json" });
      config.push({ rel: ".openclaw/extensions/reflex/index.js", kind: "raw" });
    }
  }
  return { runtime: [...runtime].sort(), config };
}

function collectRuntimeFiles(distDir: string, hosts: readonly BundleHostName[]): string[] {
  const needed = new Set<string>();
  if (hosts.includes("claude-code")) needed.add("reflex-cc.js");
  if (hosts.some((h) => h === "codex" || h === "antigravity" || h === "hermes")) {
    needed.add("reflex-hook.js");
  }
  if (hosts.includes("openclaw")) needed.add("reflex-openclaw.js");
  const missing: BundleIssue[] = [];
  for (const name of needed) {
    const p = join(distDir, name);
    if (!existsSync(p)) {
      missing.push({
        code: "MISSING_DIST_BUNDLE",
        file: p,
        message: `Built Reflex runtime bundle not found: ${p}`,
        hint: 'Run "pnpm build" in the Reflex package before building an agent bundle.',
      });
    }
  }
  if (missing.length > 0) throw new BundleError(1, missing);

  const files = [...needed].sort();
  const chunks = readdirSync(distDir)
    .filter((f) => /^chunk-.*\.js$/.test(f))
    .sort();
  files.push(...chunks);
  if (existsSync(join(distDir, "hosts.json"))) {
    files.push("hosts.json");
  }
  return files;
}

function copyPackDirectory(
  srcPackDir: string,
  destRelSegments: readonly string[],
  destRoot: string,
  destRootReal: string,
  sourceDir: string,
  sourceRootReal: string,
  trackedFiles: Map<string, string>,
): void {
  assertRegularSourceDir(srcPackDir, "pack", sourceDir, sourceRootReal);
  const destPackDir = ensureSafeOutputDir(destRoot, destRootReal, destRelSegments);
  const entries = readdirSync(srcPackDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const srcPath = join(srcPackDir, entry.name);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw new BundleError(1, {
        code: "SYMLINK_REFUSED",
        file: srcPath,
        message: `Refusing symlink inside pack directory: ${srcPath}`,
      });
    }
    if (st.isDirectory()) {
      copyPackDirectory(
        srcPath,
        [...destRelSegments, entry.name],
        destRoot,
        destRootReal,
        sourceDir,
        sourceRootReal,
        trackedFiles,
      );
    } else if (st.isFile()) {
      if (!isPathEqualOrInside(sourceRootReal, realpathSync(srcPath))) {
        throw new BundleError(1, {
          code: "SOURCE_PATH_ESCAPE",
          file: srcPath,
          message: `Pack file resolves outside blueprint source root: ${srcPath}`,
        });
      }
      const destPath = join(destPackDir, entry.name);
      assertSafeFileOrBundleError(destPath);
      copyFileSync(srcPath, destPath);
      const rel = normalizeRelPosix([...destRelSegments, entry.name].join("/"));
      trackedFiles.set(rel, sha256File(destPath));
    } else {
      throw new BundleError(1, {
        code: "INVALID_SOURCE_FILE",
        file: srcPath,
        message: `Pack entry must be a regular file or directory: ${srcPath}`,
      });
    }
  }
}

/**
 * Build a portable, self-contained Reflex agent bundle folder from an `agent.json` blueprint.
 * Validates the assembled bundle fail-closed (all rules, flows E1-E7, pack manifests, profiles, and skill links).
 */
export async function buildAgentBundle(opts: BuildBundleOptions): Promise<BuildBundleResult> {
  const { sourceDir, manifestPath } = resolveManifestInput(opts.source);
  const sourceRootReal = realpathSync(sourceDir);
  const rawManifest = readFileSync(manifestPath, "utf8");
  const manifest = parseAgentBundleManifest(rawManifest, manifestPath);
  if ("message" in manifest) {
    throw new BundleError(1, { code: "INVALID_MANIFEST", file: manifest.path, message: manifest.message });
  }

  const hosts = opts.hosts && opts.hosts.length > 0 ? [...new Set(opts.hosts)] : manifest.hosts;
  const distDir = resolve(opts.distDir);
  const outDir = resolve(opts.outDir);
  const userHome = opts.userHome ?? homedir();

  // Preflight runtime bundles and source files before creating or mutating output.
  const runtimeFiles = collectRuntimeFiles(distDir, hosts);

  if (manifest.persona) assertRegularSourceFile(join(sourceDir, manifest.persona), "persona", sourceDir, sourceRootReal);
  if (manifest.profiles) assertRegularSourceFile(join(sourceDir, manifest.profiles), "profiles.json", sourceDir, sourceRootReal);
  if (manifest.config) assertRegularSourceFile(join(sourceDir, manifest.config), "config.json", sourceDir, sourceRootReal);
  if (manifest.mcp) assertRegularSourceFile(join(sourceDir, manifest.mcp), ".mcp.json", sourceDir, sourceRootReal);
  for (const p of manifest.packs) {
    validatePackDirectory(join(sourceDir, p), sourceDir, sourceRootReal, `pack "${p}"`);
  }
  for (const a of manifest.agents) assertRegularSourceFile(join(sourceDir, a), `agent "${a}"`, sourceDir, sourceRootReal);
  for (const t of manifest.tools) assertRegularSourceFile(join(sourceDir, t), `tool "${t}"`, sourceDir, sourceRootReal);
  for (const s of manifest.seedFiles) {
    assertRegularSourceFile(join(sourceDir, s.from), `seed file "${s.from}"`, sourceDir, sourceRootReal);
  }

  // Reject --out inside (or equal to) any declared source pack before creating any output.
  const outDirRealTarget = resolvePathWithRealAncestor(outDir);
  for (const relPack of manifest.packs) {
    const srcPackReal = realpathSync(join(sourceDir, relPack));
    if (isPathEqualOrInside(srcPackReal, outDirRealTarget)) {
      throw new BundleError(1, {
        code: "OUTPUT_INSIDE_SOURCE",
        file: outDir,
        message: `Output directory cannot be inside source pack "${relPack}": ${outDir}`,
      });
    }
  }

  const resolvedSkillSources: Array<{
    id: string;
    srcFile: string;
    compile: boolean;
    state: "shadow" | "active";
  }> = [];
  for (const skill of manifest.skills) {
    const candidate = join(sourceDir, skill.path);
    assertSourceParentsSafe(candidate, sourceDir, sourceRootReal, `skill "${skill.id}"`);
    let srcFile = candidate;
    try {
      const candSt = lstatSync(candidate);
      if (candSt.isDirectory()) {
        srcFile = join(candidate, "SKILL.md");
      }
    } catch {
      // Missing candidate handled by assertRegularSourceFile below.
    }
    assertRegularSourceFile(srcFile, `skill "${skill.id}"`, sourceDir, sourceRootReal);
    resolvedSkillSources.push({
      id: skill.id,
      srcFile,
      compile: skill.compile === true,
      state: skill.state ?? "shadow",
    });
  }

  // Validate destination collisions for agents, tools, seeds, generated files, and workspace directories in preflight.
  const plannedAgentFiles: Array<{ relAgent: string; destRel: string }> = [];
  const seenAgentDests = new Map<string, string>();
  for (const relAgent of manifest.agents) {
    const destRel = `.claude/agents/${basename(relAgent)}`;
    const prev = seenAgentDests.get(destRel);
    if (prev !== undefined) {
      throw new BundleError(1, {
        code: "DUPLICATE_AGENT_DESTINATION",
        file: manifestPath,
        message: `Agent "${relAgent}" collides with "${prev}" at destination "${destRel}"`,
      });
    }
    seenAgentDests.set(destRel, relAgent);
    plannedAgentFiles.push({ relAgent, destRel });
  }

  const plannedToolFiles: Array<{ relTool: string; destRel: string }> = [];
  const seenToolDests = new Map<string, string>();
  for (const relTool of manifest.tools) {
    const destRel = `tools/${basename(relTool)}`;
    const prev = seenToolDests.get(destRel);
    if (prev !== undefined) {
      throw new BundleError(1, {
        code: "DUPLICATE_TOOL_DESTINATION",
        file: manifestPath,
        message: `Tool "${relTool}" collides with "${prev}" at destination "${destRel}"`,
      });
    }
    seenToolDests.set(destRel, relTool);
    plannedToolFiles.push({ relTool, destRel });
  }

  const includeClaudeSkills = hosts.includes("claude-code");
  const includeCrossHostSkills = hosts.some((h) => h !== "claude-code");
  const plannedSkillTargets = resolvedSkillSources.map((sk) => {
    const targets: string[] = [];
    if (includeClaudeSkills) targets.push(`.claude/skills/${sk.id}/SKILL.md`);
    if (includeCrossHostSkills) targets.push(`.agents/skills/${sk.id}/SKILL.md`);
    if (targets.length === 0) targets.push(`.claude/skills/${sk.id}/SKILL.md`);
    return { ...sk, targets };
  });

  const plannedGeneratedFiles = new Set<string>(["AGENTS.md"]);
  if (hosts.includes("claude-code")) plannedGeneratedFiles.add("CLAUDE.md");
  if (manifest.mcp) plannedGeneratedFiles.add(".mcp.json");
  for (const { destRel } of plannedAgentFiles) plannedGeneratedFiles.add(destRel);
  for (const { destRel } of plannedToolFiles) plannedGeneratedFiles.add(destRel);
  for (const sk of plannedSkillTargets) {
    for (const target of sk.targets) plannedGeneratedFiles.add(target);
  }
  const hostReq = requiredFilesForHosts(hosts);
  for (const cfg of hostReq.config) plannedGeneratedFiles.add(cfg.rel);

  for (const wsDir of manifest.workspaceDirs) {
    if (pathsCollide(wsDir, BUNDLE_HOME_REL)) {
      throw new BundleError(1, {
        code: "WORKSPACE_DESTINATION_COLLISION",
        file: manifestPath,
        message: `Workspace directory "${wsDir}" collides with managed bundle directory "${BUNDLE_HOME_REL}"`,
      });
    }
    for (const genFile of plannedGeneratedFiles) {
      if (wsDir === genFile || wsDir.startsWith(`${genFile}/`)) {
        throw new BundleError(1, {
          code: "WORKSPACE_DESTINATION_COLLISION",
          file: manifestPath,
          message: `Workspace directory "${wsDir}" collides with generated file "${genFile}"`,
        });
      }
    }
  }

  const seenSeedTargets: string[] = [];
  for (const seed of manifest.seedFiles) {
    if (pathsCollide(seed.to, BUNDLE_HOME_REL)) {
      throw new BundleError(1, {
        code: "SEED_DESTINATION_COLLISION",
        file: manifestPath,
        message: `Seed file destination "${seed.to}" collides with managed bundle directory "${BUNDLE_HOME_REL}"`,
      });
    }
    for (const genFile of plannedGeneratedFiles) {
      if (pathsCollide(seed.to, genFile)) {
        throw new BundleError(1, {
          code: "SEED_DESTINATION_COLLISION",
          file: manifestPath,
          message: `Seed file destination "${seed.to}" collides with generated file "${genFile}"`,
        });
      }
    }
    for (const wsDir of manifest.workspaceDirs) {
      if (seed.to === wsDir || wsDir.startsWith(`${seed.to}/`)) {
        throw new BundleError(1, {
          code: "SEED_WORKSPACE_COLLISION",
          file: manifestPath,
          message: `Seed file destination "${seed.to}" collides with workspace directory "${wsDir}"`,
        });
      }
    }
    for (const prevSeed of seenSeedTargets) {
      if (pathsCollide(seed.to, prevSeed)) {
        throw new BundleError(1, {
          code: "SEED_DESTINATION_COLLISION",
          file: manifestPath,
          message: `Seed file destination "${seed.to}" collides with seed file "${prevSeed}"`,
        });
      }
    }
    seenSeedTargets.push(seed.to);
  }

  // Validate profiles.json eagerly against the target outDir so `$ROOT` errors fail before writing.
  let roleNames: string[] = [];
  if (manifest.profiles) {
    const profPath = join(sourceDir, manifest.profiles);
    const parsedProf = parseProfiles(readFileSync(profPath, "utf8"), profPath, userHome, undefined, outDir);
    if ("message" in parsedProf) {
      throw new BundleError(1, { code: "INVALID_PROFILES", file: parsedProf.path, message: parsedProf.message });
    }
    roleNames = Object.keys(parsedProf.kinds).sort();
    if (manifest.defaultKind && !Object.hasOwn(parsedProf.kinds, manifest.defaultKind)) {
      throw new BundleError(1, {
        code: "UNKNOWN_DEFAULT_KIND",
        file: manifestPath,
        message: `defaultKind "${manifest.defaultKind}" is not defined in ${manifest.profiles} (found: ${roleNames.join(", ") || "none"})`,
      });
    }
  }

  // Check output directory safety and establish prior bundle ownership before mutating anything.
  const outDirExisted = existsSync(outDir);
  let priorLock: BundleLockV1 | undefined;
  if (outDirExisted) {
    assertSafeDirOrBundleError(outDir);
    const existing = readdirSync(outDir);
    if (existing.length > 0 && !opts.force) {
      throw new BundleError(1, {
        code: "OUTPUT_NOT_EMPTY",
        file: outDir,
        message: `Output directory is not empty: ${outDir}`,
        hint: "Pass --force to overwrite bundle-managed files or choose an empty --out directory.",
      });
    }
    const outRootReal = realpathSync(outDir);
    const lockCheck = inspectContainedBundleFile(outDir, outRootReal, LOCK_REL);
    if (lockCheck.status === "symlink" || lockCheck.status === "non_regular") {
      throw new BundleError(1, { code: "SYMLINK_REFUSED", file: lockCheck.badPath, message: lockCheck.message });
    }
    if (lockCheck.status === "ok") {
      try {
        const parsedLock = parseBundleLock(readFileSync(lockCheck.abs, "utf8"), lockCheck.abs);
        if (!("message" in parsedLock)) {
          priorLock = parsedLock;
        }
      } catch {
        priorLock = undefined;
      }
    }
    // Refuse replacing an existing .reflex-home/packs directory when bundle ownership cannot be established.
    const packsDirAbs = join(outDir, BUNDLE_HOME_REL, "packs");
    let packsExists = false;
    try {
      lstatSync(packsDirAbs);
      packsExists = true;
    } catch {
      packsExists = false;
    }
    if (packsExists && !priorLock) {
      throw new BundleError(1, {
        code: "UNOWNED_PACKS_DIR",
        file: packsDirAbs,
        message: `Refusing to replace existing ${BUNDLE_HOME_REL}/packs without a recognized bundle lock (${LOCK_REL})`,
        hint: "Choose an empty --out directory or remove unmanaged packs manually before rebuilding.",
      });
    }
  }

  const packNames: string[] = manifest.packs.map((p) => basename(p));
  for (const sk of resolvedSkillSources) {
    if (sk.compile) packNames.push(`skill-${sk.id}`);
  }
  const uniquePackNames = [...new Set(packNames)].sort();
  if (uniquePackNames.length !== packNames.length) {
    throw new BundleError(1, {
      code: "DUPLICATE_PACK_NAME",
      file: manifestPath,
      message: "Agent bundle declares duplicate pack names (check packs and compiled skill ids)",
    });
  }

  const skillIds = resolvedSkillSources.map((s) => s.id);
  const bundleHome = join(outDir, BUNDLE_HOME_REL);

  if (opts.dryRun) {
    return {
      name: manifest.name,
      displayName: manifest.displayName,
      outDir,
      reflexHome: bundleHome,
      dryRun: true,
      ...(manifest.defaultKind ? { defaultKind: manifest.defaultKind } : {}),
      hosts: [...hosts],
      packs: uniquePackNames,
      skills: skillIds,
      rulesCount: 0,
      flowsCount: 0,
      filesWritten: [],
    };
  }

  // Assemble and verify the complete bundle inside a staging directory before mutating outDir.
  const stageDir = mkdtempSync(join(tmpdir(), "reflex-bundle-stage-"));
  try {
    const stageRootReal = realpathSync(stageDir);
    const trackedFiles = new Map<string, string>();
    const executableModes = new Map<string, number>();

    const writeTracked = (relPosix: string, content: string | Buffer): void => {
      const parts = relPosix.split("/");
      ensureSafeOutputDir(stageDir, stageRootReal, parts.slice(0, -1));
      const dest = join(stageDir, ...parts);
      assertSafeFileOrBundleError(dest);
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      atomicWriteBytes(dest, bytes, 0o644);
      trackedFiles.set(relPosix, createHash("sha256").update(bytes).digest("hex"));
    };

    // 1. Runtime bundle (.reflex-home/runtime/)
    const runtimeDir = ensureSafeOutputDir(stageDir, stageRootReal, [BUNDLE_HOME_REL, "runtime"]);
    for (const name of runtimeFiles) {
      const src = join(distDir, name);
      const dest = join(runtimeDir, name);
      assertSafeFileOrBundleError(dest);
      copyFileSync(src, dest);
      const rel = `${BUNDLE_HOME_REL}/runtime/${name}`;
      trackedFiles.set(rel, sha256File(dest));
    }
    writeTracked(`${BUNDLE_HOME_REL}/runtime/package.json`, '{"type":"module"}\n');

    // 2. Bundled packs (.reflex-home/packs/<name>/)
    ensureSafeOutputDir(stageDir, stageRootReal, [BUNDLE_HOME_REL, "packs"]);
    for (const relPack of manifest.packs) {
      const srcPack = join(sourceDir, relPack);
      const packName = basename(srcPack);
      copyPackDirectory(srcPack, [BUNDLE_HOME_REL, "packs", packName], stageDir, stageRootReal, sourceDir, sourceRootReal, trackedFiles);
    }

    // 3. Bundled skills (.claude/skills/<id>/SKILL.md and cross-host .agents/skills/<id>/SKILL.md) + optional compilation
    const installedSkills: Array<{ id: string; paths: string[] }> = [];
    for (const sk of plannedSkillTargets) {
      installedSkills.push({ id: sk.id, paths: sk.targets });
      if (sk.compile) {
        const res = compileSkill(readFileSync(sk.srcFile), sk.srcFile, {
          mode: "deterministic",
          state: sk.state,
        });
        if (!res.report.admitted) {
          throw new BundleError(1, {
            code: "SKILL_COMPILE_FAILED",
            file: sk.srcFile,
            message: `Skill "${sk.id}" failed compilation gate: ${res.report.problems.join("; ")}`,
          });
        }
        for (const [filename, content] of Object.entries(res.files)) {
          writeTracked(`${BUNDLE_HOME_REL}/packs/skill-${sk.id}/${filename}`, content);
        }
        for (const destRel of sk.targets) writeTracked(destRel, res.thinPointer);
      } else {
        const rawSkill = readFileSync(sk.srcFile);
        for (const destRel of sk.targets) writeTracked(destRel, rawSkill);
      }
    }

    // 4. Profiles & optional Reflex config
    if (manifest.profiles) {
      writeTracked(`${BUNDLE_HOME_REL}/profiles.json`, readFileSync(join(sourceDir, manifest.profiles)));
    }
    if (manifest.config) {
      writeTracked(`${BUNDLE_HOME_REL}/config.json`, readFileSync(join(sourceDir, manifest.config)));
    }

    // 5. MCP config, subagent personas, tools, workspace dirs, seed files
    if (manifest.mcp) {
      writeTracked(".mcp.json", readFileSync(join(sourceDir, manifest.mcp)));
    }
    const bundledAgents: string[] = [];
    for (const { relAgent, destRel } of plannedAgentFiles) {
      const src = join(sourceDir, relAgent);
      const content = readFileSync(src, "utf8");
      writeTracked(destRel, content);
      bundledAgents.push(extractSubagentRoleName(src, content));
    }
    const bundledToolPaths: string[] = [];
    for (const { relTool, destRel } of plannedToolFiles) {
      const src = join(sourceDir, relTool);
      const destAbs = join(stageDir, ...destRel.split("/"));
      writeTracked(destRel, readFileSync(src));
      try {
        const mode = statSync(src).mode & 0o777;
        if (mode & 0o111) {
          chmodSync(destAbs, mode);
          executableModes.set(destRel, mode);
        }
      } catch {
        // ignore chmod errors on Windows
      }
      bundledToolPaths.push(destRel);
    }
    for (const wsDir of manifest.workspaceDirs) {
      ensureSafeOutputDir(stageDir, stageRootReal, wsDir.split("/"));
    }
    for (const seed of manifest.seedFiles) {
      writeTracked(seed.to, readFileSync(join(sourceDir, seed.from)));
    }

    // 6. Persona + bundle overview (`AGENTS.md` for all hosts, plus `CLAUDE.md` for Claude Code)
    const personaText = manifest.persona ? readFileSync(join(sourceDir, manifest.persona), "utf8") : undefined;
    const agentGuideMd = renderClaudeMarkdown({
      manifest,
      personaText,
      roleNames,
      packNames: uniquePackNames,
      installedSkills,
      toolPaths: bundledToolPaths,
    });
    writeTracked("AGENTS.md", agentGuideMd);
    if (hosts.includes("claude-code")) {
      writeTracked("CLAUDE.md", agentGuideMd);
    }

    // 7. Wire portable host hooks / extensions
    for (const host of hosts) {
      if (host === "claude-code") {
        const hooks = buildReflexHooks(`${BUNDLE_HOME_REL}/runtime/reflex-cc.js`, {
          homeFlag: BUNDLE_HOME_REL,
          ...(manifest.defaultKind ? { kindFlag: manifest.defaultKind } : {}),
          includeSubagentHooks: true,
        });
        writeTracked(".claude/settings.json", `${JSON.stringify({ hooks }, null, 2)}\n`);
      } else if (host === "codex") {
        writeTracked(".codex/hooks.json", renderCodexPortableHooks(manifest.defaultKind));
      } else if (host === "antigravity") {
        const { pluginJson, hooksJson } = renderAntigravityPortablePlugin(manifest.defaultKind);
        writeTracked(".agents/plugins/reflex/plugin.json", pluginJson);
        writeTracked(".agents/plugins/reflex/hooks.json", hooksJson);
      } else if (host === "hermes") {
        const { pluginYaml, initPy } = renderHermesPortablePlugin(manifest.defaultKind);
        writeTracked(".hermes/plugins/reflex/plugin.yaml", pluginYaml);
        writeTracked(".hermes/plugins/reflex/__init__.py", initPy);
      } else if (host === "openclaw") {
        const { pluginJson, packageJson, indexJs } = renderOpenClawPortablePlugin(manifest.defaultKind);
        writeTracked(".openclaw/extensions/reflex/openclaw.plugin.json", pluginJson);
        writeTracked(".openclaw/extensions/reflex/package.json", packageJson);
        writeTracked(".openclaw/extensions/reflex/index.js", indexJs);
      }
    }

    // 8. Write bundle lockfile into staging
    const sortedTrackedKeys = [...trackedFiles.keys()].sort();
    const sortedFiles: Record<string, string> = {};
    for (const k of sortedTrackedKeys) {
      sortedFiles[k] = trackedFiles.get(k)!;
    }
    const lock: BundleLockV1 = {
      schema: "reflex.bundle.lock",
      version: 1,
      name: manifest.name,
      displayName: manifest.displayName,
      description: manifest.description,
      reflexVersion: REFLEX_VERSION,
      ...(manifest.defaultKind ? { defaultKind: manifest.defaultKind } : {}),
      hosts: [...hosts],
      packs: uniquePackNames,
      skills: skillIds,
      agents: bundledAgents,
      tools: bundledToolPaths,
      files: sortedFiles,
    };
    const lockBytes = Buffer.from(`${JSON.stringify(lock, null, 2)}\n`, "utf8");
    const lockParts = LOCK_REL.split("/");
    ensureSafeOutputDir(stageDir, stageRootReal, lockParts.slice(0, -1));
    const stageLockDest = join(stageDir, ...lockParts);
    assertSafeFileOrBundleError(stageLockDest);
    atomicWriteBytes(stageLockDest, lockBytes, 0o644);

    // 9. Fail-closed verification of staged output BEFORE touching outDir
    const stageVerified = verifyAgentBundle(stageDir, { userHome });
    if (!stageVerified.ok) {
      throw new BundleError(1, stageVerified.issues);
    }

    const filesWritten = [...sortedTrackedKeys, LOCK_REL].sort();
    const obsoleteOwnedFiles = priorLock
      ? Object.keys(priorLock.files)
          .filter((rel) => !trackedFiles.has(rel))
          .sort()
      : [];

    // 10. Validate all target paths under outDir before the first mutation
    if (outDirExisted) {
      const outRootReal = realpathSync(outDir);
      for (const rel of filesWritten) {
        assertSafeOutputTarget(outDir, outRootReal, rel, "file");
      }
      for (const wsDir of manifest.workspaceDirs) {
        assertSafeOutputTarget(outDir, outRootReal, wsDir, "dir");
      }
      for (const rel of obsoleteOwnedFiles) {
        const obsCheck = inspectContainedBundleFile(outDir, outRootReal, rel);
        if (obsCheck.status === "symlink" || obsCheck.status === "non_regular") {
          throw new BundleError(1, { code: "SYMLINK_REFUSED", file: obsCheck.badPath, message: obsCheck.message });
        }
      }
    }

    // 11. Commit staged bundle into outDir with rollback protection
    const createdDirs: string[] = [];
    const removedDirs: string[] = [];
    const fileBackups = new Map<string, { existed: boolean; bytes?: Buffer; mode?: number }>();
    let createdOutDir = false;

    const recordFileBackup = (absPath: string): void => {
      if (fileBackups.has(absPath)) return;
      if (existsSync(absPath)) {
        const st = lstatSync(absPath);
        fileBackups.set(absPath, { existed: true, bytes: readFileSync(absPath), mode: st.mode & 0o777 });
      } else {
        fileBackups.set(absPath, { existed: false });
      }
    };

    const rollback = (): void => {
      for (const dirPath of removedDirs.slice().reverse()) {
        try {
          mkdirSync(dirPath, { recursive: true });
        } catch {
          // best-effort restore
        }
      }
      for (const [absPath, backup] of fileBackups.entries()) {
        try {
          if (backup.existed && backup.bytes !== undefined) {
            mkdirSync(dirname(absPath), { recursive: true });
            atomicWriteBytes(absPath, backup.bytes, backup.mode ?? 0o644);
          } else {
            rmSync(absPath, { force: true });
          }
        } catch {
          // best-effort rollback
        }
      }
      for (const dirPath of createdDirs.slice().reverse()) {
        try {
          rmdirSync(dirPath);
        } catch {
          // leave non-empty directories intact
        }
      }
      if (createdOutDir) {
        try {
          rmdirSync(outDir);
        } catch {
          // leave non-empty directories intact
        }
      }
    };

    try {
      if (!outDirExisted) {
        mkdirSync(outDir, { recursive: true });
        createdOutDir = true;
      }
      assertSafeDirOrBundleError(outDir);
      const outRootReal = realpathSync(outDir);

      // Ensure .reflex-home/packs exists even when manifest declares zero packs (matches prior layout).
      ensureSafeOutputDir(outDir, outRootReal, [BUNDLE_HOME_REL, "packs"], createdDirs);

      for (const wsDir of manifest.workspaceDirs) {
        ensureSafeOutputDir(outDir, outRootReal, wsDir.split("/"), createdDirs);
      }

      for (const rel of sortedTrackedKeys) {
        const parts = rel.split("/");
        ensureSafeOutputDir(outDir, outRootReal, parts.slice(0, -1), createdDirs);
        const destAbs = join(outDir, ...parts);
        assertSafeFileOrBundleError(destAbs);
        recordFileBackup(destAbs);
        const bytes = readFileSync(join(stageDir, ...parts));
        atomicWriteBytes(destAbs, bytes, 0o644);
        const execMode = executableModes.get(rel);
        if (execMode !== undefined) {
          try {
            chmodSync(destAbs, execMode);
          } catch {
            // ignore chmod errors on Windows
          }
        }
      }

      // Write bundle lockfile last among tracked artifacts.
      ensureSafeOutputDir(outDir, outRootReal, lockParts.slice(0, -1), createdDirs);
      const lockDest = join(outDir, ...lockParts);
      assertSafeFileOrBundleError(lockDest);
      recordFileBackup(lockDest);
      atomicWriteBytes(lockDest, lockBytes, 0o644);

      // Remove obsolete files owned by the prior recognized bundle lock and prune empty parent dirs.
      for (const rel of obsoleteOwnedFiles) {
        const obsCheck = inspectContainedBundleFile(outDir, outRootReal, rel);
        if (obsCheck.status !== "ok") continue;
        recordFileBackup(obsCheck.abs);
        rmSync(obsCheck.abs, { force: true });
        pruneEmptyDirsUpTo(dirname(obsCheck.abs), outDir, removedDirs);
      }

      // 12. Final fail-closed verification against committed outDir
      const verified = verifyAgentBundle(outDir, { userHome });
      if (!verified.ok) {
        throw new BundleError(1, verified.issues);
      }

      return {
        name: manifest.name,
        displayName: manifest.displayName,
        outDir,
        reflexHome: bundleHome,
        dryRun: false,
        ...(manifest.defaultKind ? { defaultKind: manifest.defaultKind } : {}),
        hosts: [...hosts],
        packs: uniquePackNames,
        skills: skillIds,
        rulesCount: verified.rulesCount,
        flowsCount: verified.flowsCount,
        filesWritten,
      };
    } catch (err) {
      rollback();
      throw err;
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Verify a built self-contained Reflex agent bundle folder offline.
 */
export function verifyAgentBundle(dir: string, opts: { userHome?: string } = {}): VerifyBundleResult {
  const outDir = resolve(dir);
  const issues: BundleIssue[] = [];
  const lockPath = join(outDir, ...LOCK_REL.split("/"));

  const emptyFailure = (issue: BundleIssue): VerifyBundleResult => ({
    ok: false,
    dir: outDir,
    hosts: [],
    packs: [],
    skills: [],
    rulesCount: 0,
    flowsCount: 0,
    issues: [issue],
  });

  if (!existsSync(outDir)) {
    return emptyFailure({
      code: "MISSING_BUNDLE_LOCK",
      file: lockPath,
      message: `Bundle lockfile not found: ${lockPath}`,
      hint: 'Build the agent folder first with "reflex bundle build <source> --out <dir>".',
    });
  }

  let outRootReal: string;
  try {
    const outSt = lstatSync(outDir);
    if (outSt.isSymbolicLink() || !outSt.isDirectory()) {
      return emptyFailure({
        code: "SYMLINK_REFUSED",
        file: outDir,
        message: `Bundle directory must be a regular directory: ${outDir}`,
      });
    }
    outRootReal = realpathSync(outDir);
  } catch (err) {
    return emptyFailure({
      code: "BUNDLE_FILE_READ_ERROR",
      file: outDir,
      message: `Failed to inspect bundle directory: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const lockCheck = inspectContainedBundleFile(outDir, outRootReal, LOCK_REL);
  if (lockCheck.status === "missing") {
    return emptyFailure({
      code: "MISSING_BUNDLE_LOCK",
      file: lockPath,
      message: `Bundle lockfile not found: ${lockPath}`,
      hint: 'Build the agent folder first with "reflex bundle build <source> --out <dir>".',
    });
  }
  if (lockCheck.status === "symlink" || lockCheck.status === "non_regular") {
    return emptyFailure({
      code: "SYMLINK_REFUSED",
      file: lockCheck.badPath,
      message: `Bundle lockfile must be a regular file inside the bundle: ${lockCheck.badPath}`,
    });
  }
  if (lockCheck.status === "error") {
    return emptyFailure({
      code: "BUNDLE_FILE_READ_ERROR",
      file: lockCheck.abs,
      message: lockCheck.message,
    });
  }

  let rawLock: string;
  try {
    rawLock = readFileSync(lockPath, "utf8");
  } catch (err) {
    return emptyFailure({
      code: "BUNDLE_FILE_READ_ERROR",
      file: lockPath,
      message: `Failed to read bundle lockfile: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const lock = parseBundleLock(rawLock, lockPath);
  if ("message" in lock) {
    return emptyFailure({ code: "INVALID_BUNDLE_LOCK", file: lock.path, message: lock.message });
  }

  // Verify every locked file exists, stays inside the bundle without symlinks, and matches its SHA-256 digest.
  for (const [rel, expectedSha] of Object.entries(lock.files)) {
    const checked = inspectContainedBundleFile(outDir, outRootReal, rel);
    if (checked.status === "missing") {
      issues.push({ code: "MISSING_BUNDLE_FILE", file: checked.abs, message: `Missing bundled file: ${rel}` });
      continue;
    }
    if (checked.status === "symlink" || checked.status === "non_regular") {
      issues.push({ code: "SYMLINK_REFUSED", file: checked.badPath, message: checked.message });
      continue;
    }
    if (checked.status === "error") {
      issues.push({ code: "BUNDLE_FILE_READ_ERROR", file: checked.abs, message: checked.message });
      continue;
    }
    let actualSha: string;
    try {
      actualSha = sha256File(checked.abs);
    } catch (err) {
      issues.push({
        code: "BUNDLE_FILE_READ_ERROR",
        file: checked.abs,
        message: `Failed to read bundled file ${rel}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    if (actualSha !== expectedSha) {
      issues.push({
        code: "HASH_MISMATCH",
        file: checked.abs,
        message: `Bundled file modified since build: ${rel}`,
      });
    }
  }

  // Verify required host runtime and configuration files independently of lock.files entries.
  const required = requiredFilesForHosts(lock.hosts);
  for (const rel of required.runtime) {
    const abs = join(outDir, ...rel.split("/"));
    const isLocked = Object.hasOwn(lock.files, rel);
    if (!isLocked) {
      issues.push({
        code: "UNLOCKED_HOST_FILE",
        file: abs,
        message: `Required host runtime file is not covered by bundle lock: ${rel}`,
      });
    }
    const checked = inspectContainedBundleFile(outDir, outRootReal, rel);
    if (checked.status === "missing") {
      issues.push({ code: "MISSING_HOST_RUNTIME", file: abs, message: `Missing required host runtime file: ${rel}` });
    } else if (!isLocked && (checked.status === "symlink" || checked.status === "non_regular")) {
      issues.push({ code: "SYMLINK_REFUSED", file: checked.badPath, message: checked.message });
    } else if (!isLocked && checked.status === "error") {
      issues.push({ code: "BUNDLE_FILE_READ_ERROR", file: checked.abs, message: checked.message });
    }
  }

  for (const { rel, kind } of required.config) {
    const abs = join(outDir, ...rel.split("/"));
    const isLocked = Object.hasOwn(lock.files, rel);
    if (!isLocked) {
      issues.push({
        code: "UNLOCKED_HOST_FILE",
        file: abs,
        message: `Required host configuration file is not covered by bundle lock: ${rel}`,
      });
    }
    const checked = inspectContainedBundleFile(outDir, outRootReal, rel);
    if (checked.status === "missing") {
      issues.push({ code: "MISSING_HOST_CONFIG", file: abs, message: `Missing ${rel}` });
      continue;
    }
    if (checked.status === "symlink" || checked.status === "non_regular") {
      if (!isLocked) {
        issues.push({ code: "SYMLINK_REFUSED", file: checked.badPath, message: checked.message });
      }
      continue;
    }
    if (checked.status === "error") {
      if (!isLocked) {
        issues.push({ code: "BUNDLE_FILE_READ_ERROR", file: checked.abs, message: checked.message });
      }
      continue;
    }
    if (kind === "claude-settings") {
      let raw: string;
      try {
        raw = readFileSync(checked.abs, "utf8");
      } catch (err) {
        if (!isLocked) {
          issues.push({
            code: "BUNDLE_FILE_READ_ERROR",
            file: checked.abs,
            message: `Failed to read ${rel}: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        continue;
      }
      const parsed = parseClaudeSettings(raw, checked.abs);
      if (!parsed.ok) {
        issues.push({ code: "INVALID_HOST_CONFIG", file: checked.abs, message: parsed.error });
      }
    } else if (kind === "json") {
      let raw: string;
      try {
        raw = readFileSync(checked.abs, "utf8");
      } catch (err) {
        if (!isLocked) {
          issues.push({
            code: "BUNDLE_FILE_READ_ERROR",
            file: checked.abs,
            message: `Failed to read ${rel}: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        continue;
      }
      try {
        const parsed = parseStrictJSON(raw.replace(/^\uFEFF/, ""));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          issues.push({ code: "INVALID_HOST_CONFIG", file: checked.abs, message: `${rel} must contain a JSON object` });
        }
      } catch (err) {
        issues.push({
          code: "INVALID_HOST_CONFIG",
          file: checked.abs,
          message: `Invalid JSON in ${rel}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // Load Reflex inventory against the bundled .reflex-home.
  const bundleHome = join(outDir, BUNDLE_HOME_REL);
  const loaded = loadReflexes({
    root: outDir,
    home: bundleHome,
    project: { key: projectKey(outDir), root: outDir },
    isTrusted: () => true,
  });

  for (const err of loaded.errors) {
    issues.push({ code: "REFLEX_LOAD_ERROR", file: err.path, message: err.message });
  }
  for (const domain of loaded.stopped) {
    issues.push({ code: "LOAD_BUDGET_STOPPED", message: `Reflex loading stopped at budget cap for domain: ${domain}` });
  }
  for (const u of [...loaded.untrusted, ...loaded.untrustedFlows, ...(loaded.untrustedProfiles ?? [])]) {
    issues.push({ code: "UNTRUSTED_FILE", file: u.path, message: `Untrusted file in bundle: ${u.path}` });
  }

  // Verify defaultKind exists in profiles.json when profiles are present.
  if (lock.defaultKind && loaded.profiles && !Object.hasOwn(loaded.profiles.kinds, lock.defaultKind)) {
    issues.push({
      code: "UNKNOWN_DEFAULT_KIND",
      file: join(bundleHome, "profiles.json"),
      message: `defaultKind "${lock.defaultKind}" is not defined in .reflex-home/profiles.json`,
    });
  }

  // Verify explicit userHome parse if custom userHome provided (mostly for tests).
  if (opts.userHome && existsSync(join(bundleHome, "profiles.json"))) {
    const profPath = join(bundleHome, "profiles.json");
    const parsedProf = parseProfiles(readFileSync(profPath, "utf8"), profPath, opts.userHome, undefined, outDir);
    if ("message" in parsedProf) {
      issues.push({ code: "INVALID_PROFILES", file: profPath, message: parsedProf.message });
    }
  }

  // Verify every bundled subagent `.claude/agents/*.md` maps to a defined `kind` in `profiles.json` when profiles exist.
  if (loaded.profiles) {
    const agentsDir = join(outDir, ".claude", "agents");
    if (existsSync(agentsDir)) {
      for (const entry of readdirSync(agentsDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const agentFile = join(agentsDir, entry.name);
        const roleName = extractSubagentRoleName(agentFile, readFileSync(agentFile, "utf8"));
        if (!Object.hasOwn(loaded.profiles.kinds, roleName)) {
          issues.push({
            code: "UNKNOWN_SUBAGENT_ROLE",
            file: agentFile,
            message: `Subagent "${roleName}" (${entry.name}) is not defined in .reflex-home/profiles.json`,
          });
        }
      }
    }
  }

  // Verify every pack's `pairsWithSkill` exists as a bundled skill (in `.claude/skills/` or `.agents/skills/`).
  if (loaded.packManifests) {
    for (const [packName, manifest] of loaded.packManifests.entries()) {
      if (manifest.pairsWithSkill) {
        const claudeSkillPath = join(outDir, ".claude", "skills", manifest.pairsWithSkill, "SKILL.md");
        const agentsSkillPath = join(outDir, ".agents", "skills", manifest.pairsWithSkill, "SKILL.md");
        if (!existsSync(claudeSkillPath) && !existsSync(agentsSkillPath)) {
          issues.push({
            code: "MISSING_PAIRED_SKILL",
            file: claudeSkillPath,
            message: `Pack "${packName}" declares pairsWithSkill "${manifest.pairsWithSkill}", but neither ${claudeSkillPath} nor ${agentsSkillPath} exists`,
          });
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    dir: outDir,
    name: lock.name,
    displayName: lock.displayName,
    ...(lock.defaultKind ? { defaultKind: lock.defaultKind } : {}),
    hosts: lock.hosts,
    packs: lock.packs,
    skills: lock.skills,
    rulesCount: loaded.reflexes.length,
    flowsCount: loaded.flows.length,
    issues,
  };
}

/**
 * Inspect a built Reflex agent bundle folder and return its structured roster of roles, packs, skills, and tools.
 */
export function inspectAgentBundle(dir: string): InspectBundleResult {
  const outDir = resolve(dir);
  const lockPath = join(outDir, ...LOCK_REL.split("/"));
  if (!existsSync(outDir)) {
    throw new BundleError(1, {
      code: "MISSING_BUNDLE_LOCK",
      file: lockPath,
      message: `Not a built Reflex agent bundle (missing ${LOCK_REL}): ${outDir}`,
    });
  }
  assertSafeDirOrBundleError(outDir);
  const outRootReal = realpathSync(outDir);
  const lockCheck = inspectContainedBundleFile(outDir, outRootReal, LOCK_REL);
  if (lockCheck.status === "missing") {
    throw new BundleError(1, {
      code: "MISSING_BUNDLE_LOCK",
      file: lockPath,
      message: `Not a built Reflex agent bundle (missing ${LOCK_REL}): ${outDir}`,
    });
  }
  if (lockCheck.status === "symlink" || lockCheck.status === "non_regular") {
    throw new BundleError(1, { code: "SYMLINK_REFUSED", file: lockCheck.badPath, message: lockCheck.message });
  }
  if (lockCheck.status === "error") {
    throw new BundleError(1, { code: "BUNDLE_FILE_READ_ERROR", file: lockCheck.abs, message: lockCheck.message });
  }

  const lock = parseBundleLock(readFileSync(lockPath, "utf8"), lockPath);
  if ("message" in lock) {
    throw new BundleError(1, { code: "INVALID_BUNDLE_LOCK", file: lock.path, message: lock.message });
  }

  const bundleHome = join(outDir, BUNDLE_HOME_REL);
  const loaded = loadReflexes({
    root: outDir,
    home: bundleHome,
    project: { key: projectKey(outDir), root: outDir },
    isTrusted: () => true,
  });

  if (loaded.errors.length > 0) {
    throw new BundleError(
      1,
      loaded.errors.map((err) => ({
        code: "REFLEX_LOAD_ERROR",
        file: err.path,
        message: err.message,
      })),
    );
  }

  const roles = loaded.profiles
    ? Object.keys(loaded.profiles.kinds)
        .sort()
        .map((kind) => {
          const spec = loaded.profiles!.kinds[kind]!;
          return {
            kind,
            ...(spec.write !== undefined ? { writeRoots: [...spec.write.roots] } : {}),
            ...(spec.packs !== undefined ? { packs: [...spec.packs] } : {}),
            ...(spec.flows !== undefined ? { flows: [...spec.flows] } : {}),
          };
        })
    : [];

  const packs = lock.packs.map((packName) => {
    const manifest = loaded.packManifests?.get(packName);
    const files = loaded.packFiles?.get(packName)?.length ?? 0;
    return {
      name: packName,
      ...(manifest ? { version: manifest.version, description: manifest.description } : {}),
      ...(manifest?.pairsWithSkill ? { pairsWithSkill: manifest.pairsWithSkill } : {}),
      files,
    };
  });

  return {
    dir: outDir,
    name: lock.name,
    displayName: lock.displayName,
    description: lock.description,
    reflexVersion: lock.reflexVersion,
    ...(lock.defaultKind ? { defaultKind: lock.defaultKind } : {}),
    hosts: lock.hosts,
    roles,
    packs,
    skills: lock.skills,
    agents: lock.agents,
    tools: lock.tools,
    rulesCount: loaded.reflexes.length,
    flowsCount: loaded.flows.length,
  };
}
