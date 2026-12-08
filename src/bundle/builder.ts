// Generic plug-and-play Reflex Agent Bundle builder, verifier, and inspector.
// Zero runtime dependencies: Node builtins and in-repo modules only.
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { buildReflexHooks, parseClaudeSettings } from "../claude-code/settings.ts";
import { compileSkill } from "../compile/compile.ts";
import { loadReflexes, parseProfiles, projectKey, REFLEX_VERSION } from "../core/index.ts";
import { assertSafeDir, assertSafeFile, atomicWriteBytes } from "../hooks/config-fs.ts";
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

function assertRegularSourceFile(filePath: string, label: string): void {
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
}

function assertRegularSourceDir(dirPath: string, label: string): void {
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
    assertRegularSourceFile(manifestPath, "agent.json");
    return { sourceDir: abs, manifestPath };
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
  skillIds: readonly string[];
  toolPaths: readonly string[];
}): string {
  const { manifest, personaText, roleNames, packNames, skillIds, toolPaths } = opts;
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

  if (skillIds.length > 0) {
    lines.push("", "### Bundled Skills");
    for (const id of skillIds) {
      lines.push(`- \`${id}\` — \`.claude/skills/${id}/SKILL.md\``);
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

function copyPackDirectory(srcPackDir: string, destPackDir: string, outDir: string, trackedFiles: Map<string, string>): void {
  assertRegularSourceDir(srcPackDir, "pack");
  mkdirSync(destPackDir, { recursive: true });
  const entries = readdirSync(srcPackDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const srcPath = join(srcPackDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new BundleError(1, {
        code: "SYMLINK_REFUSED",
        file: srcPath,
        message: `Refusing symlink inside pack directory: ${srcPath}`,
      });
    }
    const destPath = join(destPackDir, entry.name);
    if (entry.isDirectory()) {
      copyPackDirectory(srcPath, destPath, outDir, trackedFiles);
    } else if (entry.isFile()) {
      assertSafeFile(destPath);
      copyFileSync(srcPath, destPath);
      const rel = normalizeRelPosix(destPath.slice(outDir.length + 1));
      trackedFiles.set(rel, sha256File(destPath));
    }
  }
}

/**
 * Build a portable, self-contained Reflex agent bundle folder from an `agent.json` blueprint.
 * Validates the assembled bundle fail-closed (all rules, flows E1-E7, pack manifests, profiles, and skill links).
 */
export async function buildAgentBundle(opts: BuildBundleOptions): Promise<BuildBundleResult> {
  const { sourceDir, manifestPath } = resolveManifestInput(opts.source);
  const rawManifest = readFileSync(manifestPath, "utf8");
  const manifest = parseAgentBundleManifest(rawManifest, manifestPath);
  if ("message" in manifest) {
    throw new BundleError(1, { code: "INVALID_MANIFEST", file: manifest.path, message: manifest.message });
  }

  const hosts = opts.hosts && opts.hosts.length > 0 ? opts.hosts : manifest.hosts;
  const distDir = resolve(opts.distDir);
  const outDir = resolve(opts.outDir);
  const userHome = opts.userHome ?? homedir();

  // Preflight runtime bundles and source files before creating or mutating output.
  const runtimeFiles = collectRuntimeFiles(distDir, hosts);

  if (manifest.persona) assertRegularSourceFile(join(sourceDir, manifest.persona), "persona");
  if (manifest.profiles) assertRegularSourceFile(join(sourceDir, manifest.profiles), "profiles.json");
  if (manifest.config) assertRegularSourceFile(join(sourceDir, manifest.config), "config.json");
  if (manifest.mcp) assertRegularSourceFile(join(sourceDir, manifest.mcp), ".mcp.json");
  for (const p of manifest.packs) assertRegularSourceDir(join(sourceDir, p), `pack "${p}"`);
  for (const a of manifest.agents) assertRegularSourceFile(join(sourceDir, a), `agent "${a}"`);
  for (const t of manifest.tools) assertRegularSourceFile(join(sourceDir, t), `tool "${t}"`);
  for (const s of manifest.seedFiles) assertRegularSourceFile(join(sourceDir, s.from), `seed file "${s.from}"`);

  const resolvedSkillSources: Array<{
    id: string;
    srcFile: string;
    compile: boolean;
    state: "shadow" | "active";
  }> = [];
  for (const skill of manifest.skills) {
    const candidate = join(sourceDir, skill.path);
    let srcFile = candidate;
    if (existsSync(candidate) && lstatSync(candidate).isDirectory()) {
      srcFile = join(candidate, "SKILL.md");
    }
    assertRegularSourceFile(srcFile, `skill "${skill.id}"`);
    resolvedSkillSources.push({
      id: skill.id,
      srcFile,
      compile: skill.compile === true,
      state: skill.state ?? "shadow",
    });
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

  // Check output directory safety.
  if (existsSync(outDir)) {
    assertSafeDir(outDir);
    const existing = readdirSync(outDir);
    if (existing.length > 0 && !opts.force) {
      throw new BundleError(1, {
        code: "OUTPUT_NOT_EMPTY",
        file: outDir,
        message: `Output directory is not empty: ${outDir}`,
        hint: "Pass --force to overwrite bundle-managed files or choose an empty --out directory.",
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

  mkdirSync(outDir, { recursive: true });
  assertSafeDir(outDir);
  const trackedFiles = new Map<string, string>();
  const filesWritten: string[] = [];
  const writeTracked = (relPosix: string, content: string | Buffer): void => {
    const dest = join(outDir, ...relPosix.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    assertSafeFile(dest);
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    atomicWriteBytes(dest, bytes, 0o644);
    trackedFiles.set(relPosix, createHash("sha256").update(bytes).digest("hex"));
    filesWritten.push(relPosix);
  };

  // 1. Runtime bundle (.reflex-home/runtime/)
  const runtimeDir = join(bundleHome, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  for (const name of runtimeFiles) {
    const src = join(distDir, name);
    const dest = join(runtimeDir, name);
    assertSafeFile(dest);
    copyFileSync(src, dest);
    const rel = `${BUNDLE_HOME_REL}/runtime/${name}`;
    trackedFiles.set(rel, sha256File(dest));
    filesWritten.push(rel);
  }
  writeTracked(`${BUNDLE_HOME_REL}/runtime/package.json`, '{"type":"module"}\n');

  // 2. Bundled packs (.reflex-home/packs/<name>/)
  const packsRoot = join(bundleHome, "packs");
  if (opts.force && existsSync(packsRoot)) {
    rmSync(packsRoot, { recursive: true, force: true });
  }
  mkdirSync(packsRoot, { recursive: true });
  for (const relPack of manifest.packs) {
    const srcPack = join(sourceDir, relPack);
    const packName = basename(srcPack);
    const destPack = join(packsRoot, packName);
    copyPackDirectory(srcPack, destPack, outDir, trackedFiles);
    for (const rel of trackedFiles.keys()) {
      if (rel.startsWith(`${BUNDLE_HOME_REL}/packs/${packName}/`) && !filesWritten.includes(rel)) {
        filesWritten.push(rel);
      }
    }
  }

  // 3. Bundled skills (.claude/skills/<id>/SKILL.md and cross-host .agents/skills/<id>/SKILL.md) + optional compilation
  const includeClaudeSkills = hosts.includes("claude-code");
  const includeCrossHostSkills = hosts.some((h) => h !== "claude-code");
  for (const sk of resolvedSkillSources) {
    const targets: string[] = [];
    if (includeClaudeSkills) targets.push(`.claude/skills/${sk.id}/SKILL.md`);
    if (includeCrossHostSkills) targets.push(`.agents/skills/${sk.id}/SKILL.md`);
    if (targets.length === 0) targets.push(`.claude/skills/${sk.id}/SKILL.md`);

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
      for (const destRel of targets) writeTracked(destRel, res.thinPointer);
    } else {
      const rawSkill = readFileSync(sk.srcFile);
      for (const destRel of targets) writeTracked(destRel, rawSkill);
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
  for (const relAgent of manifest.agents) {
    const src = join(sourceDir, relAgent);
    const destRel = `.claude/agents/${basename(relAgent)}`;
    const content = readFileSync(src, "utf8");
    writeTracked(destRel, content);
    bundledAgents.push(extractSubagentRoleName(src, content));
  }
  const bundledToolPaths: string[] = [];
  for (const relTool of manifest.tools) {
    const src = join(sourceDir, relTool);
    const destRel = `tools/${basename(relTool)}`;
    const destAbs = join(outDir, ...destRel.split("/"));
    writeTracked(destRel, readFileSync(src));
    try {
      const mode = statSync(src).mode & 0o777;
      if (mode & 0o111) chmodSync(destAbs, mode);
    } catch {
      // ignore chmod errors on Windows
    }
    bundledToolPaths.push(destRel);
  }
  for (const wsDir of manifest.workspaceDirs) {
    mkdirSync(join(outDir, ...wsDir.split("/")), { recursive: true });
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
    skillIds,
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

  // 8. Write bundle lockfile
  const sortedFiles: Record<string, string> = {};
  for (const k of [...trackedFiles.keys()].sort()) {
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
  const lockDest = join(outDir, ...LOCK_REL.split("/"));
  atomicWriteBytes(lockDest, Buffer.from(`${JSON.stringify(lock, null, 2)}\n`, "utf8"), 0o644);
  filesWritten.push(LOCK_REL);

  // 9. Fail-closed full verification of the assembled bundle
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
    filesWritten: filesWritten.sort(),
  };
}

/**
 * Verify a built self-contained Reflex agent bundle folder offline.
 */
export function verifyAgentBundle(dir: string, opts: { userHome?: string } = {}): VerifyBundleResult {
  const outDir = resolve(dir);
  const issues: BundleIssue[] = [];
  const lockPath = join(outDir, ...LOCK_REL.split("/"));

  if (!existsSync(lockPath)) {
    return {
      ok: false,
      dir: outDir,
      hosts: [],
      packs: [],
      skills: [],
      rulesCount: 0,
      flowsCount: 0,
      issues: [
        {
          code: "MISSING_BUNDLE_LOCK",
          file: lockPath,
          message: `Bundle lockfile not found: ${lockPath}`,
          hint: 'Build the agent folder first with "reflex bundle build <source> --out <dir>".',
        },
      ],
    };
  }

  const lockSt = lstatSync(lockPath);
  if (lockSt.isSymbolicLink() || !lockSt.isFile()) {
    return {
      ok: false,
      dir: outDir,
      hosts: [],
      packs: [],
      skills: [],
      rulesCount: 0,
      flowsCount: 0,
      issues: [{ code: "SYMLINK_REFUSED", file: lockPath, message: `Bundle lockfile must be a regular file: ${lockPath}` }],
    };
  }

  const lock = parseBundleLock(readFileSync(lockPath, "utf8"), lockPath);
  if ("message" in lock) {
    return {
      ok: false,
      dir: outDir,
      hosts: [],
      packs: [],
      skills: [],
      rulesCount: 0,
      flowsCount: 0,
      issues: [{ code: "INVALID_BUNDLE_LOCK", file: lock.path, message: lock.message }],
    };
  }

  // Verify every locked file exists, is not a symlink, and matches its SHA-256 digest.
  for (const [rel, expectedSha] of Object.entries(lock.files)) {
    const abs = join(outDir, ...rel.split("/"));
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      issues.push({ code: "MISSING_BUNDLE_FILE", file: abs, message: `Missing bundled file: ${rel}` });
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      issues.push({ code: "SYMLINK_REFUSED", file: abs, message: `Bundled file is not a regular file: ${rel}` });
      continue;
    }
    const actualSha = sha256File(abs);
    if (actualSha !== expectedSha) {
      issues.push({
        code: "HASH_MISMATCH",
        file: abs,
        message: `Bundled file modified since build: ${rel}`,
      });
    }
  }

  // Verify host configuration files.
  if (lock.hosts.includes("claude-code")) {
    const ccSettings = join(outDir, ".claude", "settings.json");
    if (!existsSync(ccSettings)) {
      issues.push({ code: "MISSING_HOST_CONFIG", file: ccSettings, message: "Missing .claude/settings.json" });
    } else {
      const parsed = parseClaudeSettings(readFileSync(ccSettings, "utf8"), ccSettings);
      if (!parsed.ok) {
        issues.push({ code: "INVALID_HOST_CONFIG", file: ccSettings, message: parsed.error });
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
  if (!existsSync(lockPath)) {
    throw new BundleError(1, {
      code: "MISSING_BUNDLE_LOCK",
      file: lockPath,
      message: `Not a built Reflex agent bundle (missing ${LOCK_REL}): ${outDir}`,
    });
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
