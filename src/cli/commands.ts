// Core parity commands for the unified Reflex CLI across all 4 hosts:
// status, trust, pause, resume, check, report, learn, review, distill, global, export.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { canonicalJSON, hostProfile } from "../core/hosts.ts";
import {
  checkFlow,
  checkFlowInventory,
  currentStep,
  flowReport,
  inspectFlow,
  isFlowFile,
  learnedDirOf,
  parsePackManifest,
  parseProfiles,
  parseReflex,
  sha256,
  validatePackDependencies,
} from "../core/index.ts";
import { validJudgeModel, validJudgeUrl } from "../core/judge.ts";
import { readBounded } from "../core/load.ts";
import { laneIdOf } from "../core/project.ts";
import {
  envPaused,
  journalTypes,
  judgeEpoch,
  pausedFlag,
  readJournal,
  sessionsDir,
} from "../hooks/journal.ts";
import {
  applyGlobal,
  applyProposal,
  autoApply,
  brief,
  clusters,
  distilled,
  evidenceRows,
  globalDir,
  globalProposals,
  openLog,
  outcomesByHash,
  readPool,
  readProjectLogs,
  reportTable,
  review,
  summarize,
  trustHashes,
  verdictRow,
} from "../loop/index.ts";
import { flowRunReportLines, flowRunStats } from "../loop/dashboard.ts";
import { exportHome } from "../loop/evidence.ts";
import { canonicalEvidence } from "../loop/evidence-schema.ts";
import { reviewHarness } from "../loop/harness.ts";
import { checkRow, parseLogFilename } from "../loop/log.ts";
import { usageComparison } from "../loop/outcome.ts";
import { HOST_REGISTRY, hookHosts, implementedHosts } from "../hosts/registry.ts";
import { KNOWN_HOSTS, type ApplyOutcome, type Config, type Flow, type KnownHostName, type LogRow, type PackManifest, type Proposal, type ReflexScope } from "../types.ts";
import { registerDoctorCommand } from "./doctor.ts";
import { loadProjectContext, resolveOsHome, resolveProject, resolveReflexHome } from "./project.ts";
import { CliError, emitJson, type CliErrorDetail, type CliIO, type CliRegistry } from "./registry.ts";

const ALL_HOSTS = KNOWN_HOSTS;
const SKIP_DOC_FILES = new Set(["skill.md", "readme.md"]);

function assertValidTrustFile(home: string): void {
  const file = join(home, "trust.json");
  if (!existsSync(file)) return;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      !("hashes" in raw) ||
      typeof raw.hashes !== "object" ||
      raw.hashes === null ||
      Array.isArray(raw.hashes)
    ) {
      throw new Error("Invalid trust document; refusing to overwrite it");
    }
  } catch (err) {
    throw new CliError(1, {
      code: "CORRUPT_TRUST",
      file,
      message: err instanceof Error ? err.message : "Invalid trust.json; refusing to overwrite it",
      hint: `Inspect or repair ${file} before running reflex trust.`,
    });
  }
}

const FLOW_TYPE = "dev.reflex.flow";

function judgeDiagnosticFor(config: Config): string | undefined {
  if (!config.llmJudgeEnabled || (validJudgeUrl(config.llmJudgeLocalUrl) && validJudgeModel(config.llmJudgeModel))) {
    return undefined;
  }
  return "local judge unavailable — valid literal-loopback URL and nonempty model identifier required";
}

function extractFlowFacts(rawFacts: unknown): Record<string, string> {
  const facts: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!rawFacts || typeof rawFacts !== "object") return facts;
  for (const [k, v] of Object.entries(rawFacts as Record<string, unknown>)) {
    const val =
      typeof v === "string"
        ? v
        : v && typeof v === "object" && typeof (v as { v?: unknown }).v === "string"
          ? (v as { v: string }).v
          : undefined;
    if (val !== undefined) {
      Object.defineProperty(facts, k, { value: val, enumerable: true, writable: true, configurable: true });
    }
  }
  return facts;
}

function summarizeJournalFlows(entries: ReturnType<typeof readJournal>, flows: Flow[]): string[] {
  const byKey = new Map<string, Flow>();
  for (const f of flows) byKey.set(`${f.scope}/${f.id}`, f);
  const latest = new Map<string, { active: boolean; displayKey: string; facts: Record<string, string>; yieldOwner?: string }>();
  for (const entry of entries) {
    if (entry.customType !== FLOW_TYPE || !entry.data || typeof entry.data !== "object") continue;
    const d = entry.data as { key?: unknown; run?: unknown; stack?: unknown };
    if (typeof d.key !== "string" || !d.run || typeof d.run !== "object") continue;
    const run = d.run as { active?: unknown; facts?: unknown };
    const stack =
      d.stack && typeof d.stack === "object"
        ? (d.stack as { frames?: unknown; yieldOwner?: { owner?: unknown } })
        : undefined;
    let displayKey = d.key;
    let rawFacts: unknown = run.facts;
    if (Array.isArray(stack?.frames) && stack.frames.length > 0) {
      const leaf = stack.frames[stack.frames.length - 1];
      if (leaf && typeof leaf === "object") {
        const leafObj = leaf as { key?: unknown; run?: unknown };
        if (typeof leafObj.key === "string" && leafObj.run && typeof leafObj.run === "object") {
          displayKey = leafObj.key;
          rawFacts = (leafObj.run as { facts?: unknown }).facts;
        }
      }
    }
    const facts = extractFlowFacts(rawFacts);
    latest.set(d.key, {
      active: run.active === true,
      displayKey,
      facts,
      ...(typeof stack?.yieldOwner?.owner === "string" ? { yieldOwner: stack.yieldOwner.owner } : {}),
    });
  }
  const lines: string[] = [];
  for (const [, snap] of latest) {
    if (!snap.active) continue;
    const flow = byKey.get(snap.displayKey);
    const stepName = flow ? (currentStep(flow, (name) => (Object.hasOwn(snap.facts, name) ? snap.facts[name]! : "?"))?.name ?? "?") : "?";
    lines.push(
      `flow ${snap.displayKey}${flow?.state === "shadow" ? " (shadow)" : ""} at ${stepName}${snap.yieldOwner ? ` — yield to ${snap.yieldOwner}` : ""}`,
    );
  }
  return lines;
}

function collectHookSessions(
  home: string,
  host: KnownHostName,
  stateDir: string,
  journalPrefix: string,
  projectRoot: string,
  flows: Flow[],
): { session: string; host: string; lines: string[] }[] {
  const types = journalTypes(journalPrefix);
  const sessions = sessionsDir(home, stateDir);
  if (!existsSync(sessions)) return [];

  const out: { session: string; host: string; lines: string[] }[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(sessions).filter((n) => n.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }

  for (const name of names) {
    const entries = readJournal(join(sessions, name));
    const projectEntry = [...entries].reverse().find((entry) => entry.customType === types.project);
    const savedProject = projectEntry?.data;
    if (!savedProject || typeof savedProject !== "object" || !("root" in savedProject) || savedProject.root !== projectRoot) {
      continue;
    }
    const summary = summarizeJournalFlows(entries, flows);
    if (summary.length > 0) {
      out.push({ session: name.slice(0, -6), host, lines: summary });
    }
  }
  return out;
}

function registerStatus(registry: CliRegistry): void {
  registry.register({
    name: "status",
    summary: "Show loaded rules, flows, trust status, pause flags, and evidence summary",
    usage: "reflex status [dir] [--dir <path>] [--json]",
    options: [{ name: "dir", type: "string", valueName: "<path>", description: "Project directory (default: cwd)." }],
    examples: ["reflex status", "reflex status . --json"],
    run(args, io) {
      const target = resolve(io.cwd, args.getString("dir") ?? args.positionals[0] ?? io.cwd);
      const { home, project, config, loaded } = loadProjectContext(target, io.env);
      const active = loaded.reflexes.filter((r) => r.state === "active").length;
      const shadow = loaded.reflexes.length - active;
      const untrustedRules = loaded.untrusted.length;
      const untrustedFlows = loaded.untrustedFlows.length;
      const untrustedProfiles = loaded.untrustedProfiles?.length ?? 0;
      const untrustedTotal = untrustedRules + untrustedFlows + untrustedProfiles;

      const pauseDescs = hookHosts();
      const pausedByHost = new Map<KnownHostName, boolean>();
      for (const desc of pauseDescs) {
        pausedByHost.set(desc.id, existsSync(pausedFlag(home, desc.stateDir ?? desc.id)));
      }
      const envPause = envPaused(io.env.REFLEX_PAUSED);
      const judgeDiagnostic = judgeDiagnosticFor(config);

      const pool = readPool(home);
      const rows = readProjectLogs(home, project.key).rows;
      const evidence = evidenceRows({
        projectRules: loaded.reflexes.filter((r) => r.scope === "project" && r.learned),
        harnessRules: loaded.reflexes.filter((r) => r.scope === "harness"),
        projectRows: rows,
        pool: pool.errors.length === 0 ? pool : undefined,
        config,
        root: project.root,
      });
      const evidenceSummary = summarize(evidence);
      const sessions = implementedHosts().flatMap((id) => {
        const desc = HOST_REGISTRY[id];
        if (!desc?.stateDir || !desc.journalPrefix) return [];
        return collectHookSessions(home, id, desc.stateDir, desc.journalPrefix, project.root, loaded.flows);
      });

      const packs = loaded.packFiles
        ? [...loaded.packFiles.entries()]
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([name, files]) => ({
              name,
              files: files.length,
              digest: sha256(files.length ? `${[...files].sort().join("\n")}\n` : "").slice(0, 12),
            }))
        : undefined;

      if (args.json) {
        const pausedJson: Record<string, boolean> = {
          claudeCode: (pausedByHost.get("claude-code") ?? false) || envPause,
          codex: (pausedByHost.get("codex") ?? false) || envPause,
        };
        for (const desc of pauseDescs) {
          const isPaused = (pausedByHost.get(desc.id) ?? false) || envPause;
          if (desc.pausedKey && desc.pausedKey !== "claudeCode" && desc.pausedKey !== "codex") {
            pausedJson[desc.pausedKey] = isPaused;
          }
          if (desc.id !== "claude-code" && desc.id !== "codex") {
            pausedJson[desc.id] = isPaused;
          }
        }
        pausedJson.env = envPause;

        emitJson(io, {
          home,
          project,
          paused: pausedJson,
          counts: {
            loaded: loaded.reflexes.length,
            active,
            shadow,
            untrusted: untrustedTotal,
            untrustedRules,
            untrustedFlows,
            untrustedProfiles,
            invalid: loaded.errors.length,
            flows: loaded.flows.length,
          },
          capabilities: Object.fromEntries(ALL_HOSTS.map((h) => [h, hostProfile(h)])),
          ...(judgeDiagnostic ? { judgeDiagnostic } : {}),
          stopped: loaded.stopped,
          errors: loaded.errors,
          untrusted: [
            ...loaded.untrusted.map((r) => ({ kind: "rule", id: r.id, path: r.path, hash: r.hash })),
            ...loaded.untrustedFlows.map((f) => ({ kind: "flow", id: f.id, path: f.path, hash: f.hash })),
            ...(loaded.untrustedProfiles ?? []).map((p) => ({ kind: "profiles", path: p.path, hash: p.hash })),
          ],
          packs: packs ?? null,
          flows: loaded.flows.map((f) => ({ id: f.id, scope: f.scope, path: f.path, steps: f.steps.length })),
          sessions,
          evidenceSummary,
        });
        return 0;
      }

      const pausedNames = pauseDescs.filter((d) => pausedByHost.get(d.id)).map((d) => d.id);
      const pauseNote =
        pausedNames.length === pauseDescs.length && pauseDescs.length > 0
          ? " (paused)"
          : envPause
            ? " (paused by REFLEX_PAUSED)"
            : pausedNames.length > 0
              ? ` (${pausedNames.join(", ")} paused)`
              : "";
      const lines: string[] = [
        `reflex project ${project.key} (${project.root})${pauseNote}`,
        `  home ${home}`,
        `  hosts ${ALL_HOSTS.map((h) => `${h}:${canonicalJSON(hostProfile(h))}`).join(" | ")}`,
        `  ${loaded.reflexes.length} loaded (${active} active, ${shadow} shadow)` +
          `${untrustedTotal > 0 ? `, ${untrustedTotal} untrusted` : ""}` +
          `${loaded.errors.length > 0 ? `, ${loaded.errors.length} invalid` : ""}`,
        ...(judgeDiagnostic ? [`  ${judgeDiagnostic}`] : []),
        ...(loaded.stopped.length > 0
          ? [`  loading stopped at a cap (${loaded.stopped.join(", ")}): later rules in that domain are absent`]
          : []),
        ...loaded.errors.slice(0, 5).map((e) => `  invalid ${e.path}: ${e.message}`),
        ...(loaded.errors.length > 5 ? [`  ... ${loaded.errors.length - 5} more invalid`] : []),
        ...[...loaded.untrusted, ...loaded.untrustedFlows, ...(loaded.untrustedProfiles ?? [])].map(
          (r) => `  untrusted ${r.path}`,
        ),
        ...(packs === undefined
          ? ["  pack inventory unavailable — loading refused or incomplete"]
          : packs.map((p) => `  pack ${p.name}: ${p.files} file(s) digest ${p.digest}`)),
        ...(loaded.flows.length + untrustedFlows > 0
          ? [`  ${loaded.flows.length} flow(s)${untrustedFlows > 0 ? `, ${untrustedFlows} untrusted` : ""}`]
          : []),
        ...sessions.flatMap((s) => [`  session [${s.host}] ${s.session}`, ...s.lines.map((l) => `    ${l}`)]),
        ...evidenceSummary.map((l) => `  ${l}`),
      ];
      io.stdout(`${lines.join("\n")}\n`);
      return 0;
    },
  });
}

function registerTrust(registry: CliRegistry): void {
  registry.register({
    name: "trust",
    summary: "Approve untrusted project rules, flows, and profiles.json",
    usage: "reflex trust [dir] [--dir <path>] [--dry-run] [--yes] [--json]",
    options: [
      { name: "dir", type: "string", valueName: "<path>", description: "Project directory (default: cwd)." },
      { name: "dry-run", type: "boolean", description: "List untrusted items without updating trust.json." },
      { name: "yes", short: "y", type: "boolean", description: "Confirm trusting project items non-interactively." },
    ],
    examples: ["reflex trust . --dry-run --json", "reflex trust . --yes --json"],
    run(args, io) {
      const target = resolve(io.cwd, args.getString("dir") ?? args.positionals[0] ?? io.cwd);
      const dryRun = args.getBoolean("dry-run");
      const { home, project, loaded } = loadProjectContext(target, io.env);
      assertValidTrustFile(home);

      const pending = [
        ...loaded.untrusted.map((r) => ({ kind: "rule", path: r.path, hash: r.hash })),
        ...loaded.untrustedFlows.map((f) => ({ kind: "flow", path: f.path, hash: f.hash })),
        ...(loaded.untrustedProfiles ?? []).map((p) => ({ kind: "profiles", path: p.path, hash: p.hash })),
      ];

      if (pending.length === 0) {
        if (args.json) {
          emitJson(io, { project: project.key, dryRun, trusted: 0, files: [] });
        } else {
          io.stdout("reflex: nothing untrusted\n");
        }
        return 0;
      }

      if (!dryRun) {
        try {
          trustHashes(home, pending.map((p) => p.hash));
        } catch (err) {
          throw new CliError(1, {
            code: "TRUST_ERROR",
            file: join(home, "trust.json"),
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (args.json) {
        emitJson(io, {
          project: project.key,
          dryRun,
          trusted: pending.length,
          files: pending,
        });
      } else {
        const verb = dryRun ? "would trust" : "trusted";
        io.stdout([`reflex: ${verb} ${pending.length} file(s)`, ...pending.map((p) => `  ${p.path}`)].join("\n") + "\n");
      }
      return 0;
    },
  });
}

function registerPauseResume(registry: CliRegistry): void {
  const pauseDescs = hookHosts();
  const hookHostIds = pauseDescs.map((d) => d.id);
  const hostChoices = ["all", "auto", ...hookHostIds] as const;
  const hostOpt = {
    name: "host",
    type: "string" as const,
    valueName: "<target>",
    choices: hostChoices,
    description: "Host pause flags to toggle (default: all).",
  };
  const commonOpts = [
    hostOpt,
    { name: "dry-run", type: "boolean" as const, description: "Preview pause state change without writing files." },
    { name: "yes", short: "y", type: "boolean" as const, description: "Confirm non-interactively." },
  ];

  registry.register({
    name: "pause",
    summary: "Pause Reflex actions across hook-based host sessions (logging continues)",
    usage: `reflex pause [--host all|auto|${hookHostIds.join("|")}] [--dry-run] [--yes] [--json]`,
    options: commonOpts,
    examples: ["reflex pause --json", "reflex pause --host codex --yes"],
    run(args, io) {
      const home = resolveReflexHome(io.env);
      const dryRun = args.getBoolean("dry-run");
      const target = args.getString("host") ?? "all";
      const selected =
        target === "all" || target === "auto"
          ? pauseDescs
          : pauseDescs.filter((d) => d.id === target);
      const hosts = selected.map((d) => d.id);

      if (!dryRun) {
        for (const desc of selected) {
          const stateDir = desc.stateDir ?? desc.id;
          const flag = pausedFlag(home, stateDir);
          const epoch = judgeEpoch(home, stateDir);
          mkdirSync(dirname(flag), { recursive: true });
          writeFileSync(flag, "");
          mkdirSync(dirname(epoch), { recursive: true });
          writeFileSync(epoch, randomUUID());
        }
      }

      if (args.json) {
        emitJson(io, {
          action: "pause",
          dryRun,
          hosts,
          envPaused: envPaused(io.env.REFLEX_PAUSED),
        });
      } else {
        io.stdout(
          `${dryRun ? "would pause" : "reflex paused"} in ${hosts.join(" and ")} sessions (logging continues; live OMP/Pi sessions use /reflex pause)\n`,
        );
      }
      return 0;
    },
  });

  registry.register({
    name: "resume",
    summary: "Resume Reflex actions across hook-based host sessions",
    usage: `reflex resume [--host all|auto|${hookHostIds.join("|")}] [--dry-run] [--yes] [--json]`,
    options: commonOpts,
    examples: ["reflex resume --json", "reflex resume --host claude-code --yes"],
    run(args, io) {
      const home = resolveReflexHome(io.env);
      const dryRun = args.getBoolean("dry-run");
      const target = args.getString("host") ?? "all";
      const selected =
        target === "all" || target === "auto"
          ? pauseDescs
          : pauseDescs.filter((d) => d.id === target);
      const hosts = selected.map((d) => d.id);

      if (!dryRun) {
        for (const desc of selected) {
          const stateDir = desc.stateDir ?? desc.id;
          rmSync(pausedFlag(home, stateDir), { force: true });
          const epoch = judgeEpoch(home, stateDir);
          mkdirSync(dirname(epoch), { recursive: true });
          writeFileSync(epoch, randomUUID());
        }
      }

      if (args.json) {
        emitJson(io, {
          action: "resume",
          dryRun,
          hosts,
          envPaused: envPaused(io.env.REFLEX_PAUSED),
        });
      } else {
        io.stdout(
          `${dryRun ? "would resume" : "reflex resumed"} in ${hosts.join(" and ")} sessions (live OMP/Pi sessions use /reflex resume)\n`,
        );
      }
      return 0;
    },
  });
}

function collectMdFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!entry.name.toLowerCase().endsWith(".md")) continue;
    if (SKIP_DOC_FILES.has(entry.name.toLowerCase())) continue;
    out.push(join(dir, entry.name));
  }
  return out;
}

function loadAmbientHomeFlowsAndPacks(home: string): {
  contextFlows: Flow[];
  manifests: Map<string, { manifest: PackManifest; path: string }>;
  presentPacks: Set<string>;
} {
  const contextFlows: Flow[] = [];
  const manifests = new Map<string, { manifest: PackManifest; path: string }>();
  const presentPacks = new Set<string>();

  for (const file of collectMdFiles(home)) {
    const read = readBounded(file);
    if (!read.content) continue;
    const text = read.content.toString("utf8");
    if (!isFlowFile(text)) continue;
    const parsed = inspectFlow(text, file, "user", true);
    if (!("message" in parsed)) contextFlows.push(parsed.flow);
  }

  const packsRoot = join(home, "packs");
  if (existsSync(packsRoot)) {
    for (const entry of readdirSync(packsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      presentPacks.add(entry.name);
      const packDir = join(packsRoot, entry.name);
      const manifestPath = join(packDir, "pack.json");
      if (existsSync(manifestPath)) {
        const read = readBounded(manifestPath);
        if (read.content) {
          const m = parsePackManifest(read.content.toString("utf8"), manifestPath, entry.name);
          if (!("message" in m)) manifests.set(entry.name, { manifest: m, path: manifestPath });
        }
      }
      for (const file of collectMdFiles(packDir)) {
        const read = readBounded(file);
        if (!read.content) continue;
        const text = read.content.toString("utf8");
        if (!isFlowFile(text)) continue;
        const parsed = inspectFlow(text, file, "pack", true);
        if (!("message" in parsed)) contextFlows.push(parsed.flow);
      }
    }
  }
  return { contextFlows, manifests, presentPacks };
}

function inferDirScope(dir: string, mdFiles: readonly string[], home: string, explicitScope?: ReflexScope): ReflexScope {
  if (explicitScope) return explicitScope;
  if (existsSync(join(dir, "pack.json"))) return "pack";
  const packsRoot = resolve(join(home, "packs"));
  const absDir = resolve(dir);
  const relPacks = relative(packsRoot, absDir);
  if (relPacks && !relPacks.startsWith("..") && !relPacks.includes("\\") && !relPacks.includes("/")) {
    return "pack";
  }
  if (basename(absDir) === ".reflex") return "project";
  for (const file of mdFiles) {
    const read = readBounded(file);
    if (!read.content) continue;
    const text = read.content.toString("utf8");
    if (/^\s*run:\s*pack\//m.test(text)) return "pack";
    if (/^\s*run:\s*project\//m.test(text)) return "project";
  }
  return "project";
}

function registerCheck(registry: CliRegistry): void {
  registry.register({
    name: "check",
    summary: "Validate rules, flows (E1-E7), profiles.json, and pack.json manifests",
    usage: "reflex check [path...] [--scope project|user|pack] [--json]",
    options: [
      {
        name: "scope",
        type: "string",
        valueName: "<scope>",
        choices: ["project", "user", "pack"] as const,
        description: "Force validation scope instead of auto-detecting.",
      },
    ],
    examples: ["reflex check . --json", "reflex check ~/.reflex/packs/cmd-rail --json"],
    run(args, io) {
      const explicitScope = args.getString("scope") as ReflexScope | undefined;
      const home = resolveReflexHome(io.env);
      const osHome = resolveOsHome(io.env);
      const targets = args.positionals.length > 0 ? args.positionals : [io.cwd];
      const ambient = loadAmbientHomeFlowsAndPacks(home);

      const errors: CliErrorDetail[] = [];
      const checkedFiles: string[] = [];
      const checkedRules: { id: string; scope: ReflexScope; path: string }[] = [];
      const targetFlows: Flow[] = [];
      const seenPaths = new Set<string>();

      const validateProfilesFile = (filePath: string): void => {
        const read = readBounded(filePath);
        if (read.err || !read.content) {
          errors.push({ code: "READ_ERROR", file: filePath, message: read.err ?? "Failed to read profiles.json" });
          return;
        }
        const parsed = parseProfiles(read.content.toString("utf8"), filePath, osHome, undefined, io.cwd);
        if ("message" in parsed) {
          errors.push({ code: "PROFILE_PARSE_ERROR", file: parsed.path, message: parsed.message });
        }
      };

      const validatePackDirManifest = (packDir: string): void => {
        const manifestPath = join(packDir, "pack.json");
        if (!existsSync(manifestPath)) return;
        const packName = basename(packDir);
        const read = readBounded(manifestPath);
        if (read.err || !read.content) {
          errors.push({ code: "READ_ERROR", file: manifestPath, message: read.err ?? "Failed to read pack.json" });
          return;
        }
        const parsed = parsePackManifest(read.content.toString("utf8"), manifestPath, packName);
        if ("message" in parsed) {
          errors.push({ code: "PACK_MANIFEST_ERROR", file: parsed.path, message: parsed.message });
          return;
        }
        const manifests = new Map(ambient.manifests);
        manifests.set(packName, { manifest: parsed, path: manifestPath });
        const present = new Set(ambient.presentPacks);
        present.add(packName);
        const depCheck = validatePackDependencies(manifests, present);
        for (const err of depCheck.errors) {
          if (err.path === manifestPath || depCheck.invalidPacks.has(packName)) {
            errors.push({ code: "PACK_DEPENDENCY_ERROR", file: err.path, message: err.message });
          }
        }
      };

      const validateMdFile = (filePath: string, scope: ReflexScope): void => {
        const abs = resolve(filePath);
        if (seenPaths.has(abs)) return;
        seenPaths.add(abs);
        checkedFiles.push(abs);
        const read = readBounded(abs);
        if (read.err || !read.content) {
          errors.push({ code: "READ_ERROR", file: abs, message: read.err ?? "Failed to read file" });
          return;
        }
        const text = read.content.toString("utf8");
        if (isFlowFile(text)) {
          const r = inspectFlow(text, abs, scope, true);
          if ("message" in r) {
            errors.push({ code: "FLOW_PARSE_ERROR", file: r.path, message: r.message });
          } else {
            targetFlows.push(r.flow);
          }
          return;
        }
        const parsed = parseReflex(text, abs, scope);
        if ("message" in parsed) {
          errors.push({ code: "RULE_PARSE_ERROR", file: parsed.path, message: parsed.message });
          return;
        }
        checkedRules.push({ id: parsed.id, scope: parsed.scope, path: parsed.path });
      };

      for (const rawTarget of targets) {
        const abs = resolve(io.cwd, rawTarget);
        if (!existsSync(abs)) {
          throw new CliError(1, {
            code: "NOT_FOUND",
            file: abs,
            message: `Path not found: ${abs}`,
          });
        }
        const st = statSync(abs);
        if (st.isFile()) {
          const lower = basename(abs).toLowerCase();
          if (lower === "pack.json") {
            validatePackDirManifest(dirname(abs));
          } else if (lower === "profiles.json") {
            validateProfilesFile(abs);
          } else {
            const read = readBounded(abs);
            const text = read.content?.toString("utf8") ?? "";
            const inferred: ReflexScope =
              explicitScope ??
              (existsSync(join(dirname(abs), "pack.json")) || /^\s*run:\s*pack\//m.test(text)
                ? "pack"
                : "project");
            validateMdFile(abs, inferred);
          }
          continue;
        }
        if (!st.isDirectory()) continue;

        const dotReflex = join(abs, ".reflex");
        if (existsSync(dotReflex) && statSync(dotReflex).isDirectory()) {
          const scope = explicitScope ?? "project";
          const prof = join(dotReflex, "profiles.json");
          if (existsSync(prof)) validateProfilesFile(prof);
          for (const f of collectMdFiles(dotReflex)) validateMdFile(f, scope);
          const learned = join(dotReflex, "learned");
          if (existsSync(learned) && statSync(learned).isDirectory()) {
            for (const f of collectMdFiles(learned)) validateMdFile(f, scope);
          }
          continue;
        }

        validatePackDirManifest(abs);
        const prof = join(abs, "profiles.json");
        if (existsSync(prof)) validateProfilesFile(prof);
        const mdFiles = collectMdFiles(abs);
        const scope = inferDirScope(abs, mdFiles, home, explicitScope);
        for (const f of mdFiles) validateMdFile(f, scope);
      }

      // Build flow verification inventory: target flows take precedence over ambient context flows with same key.
      const targetKeys = new Set(targetFlows.map((f) => `${f.scope}/${f.id}`));
      const inventory = [...targetFlows, ...ambient.contextFlows.filter((f) => !targetKeys.has(`${f.scope}/${f.id}`))];
      const stackRoots = targetFlows
        .filter((f) => f.steps.some((s) => s.run) || Boolean(f.params?.length))
        .map((f) => `${f.scope}/${f.id}`);
      const stackReports = stackRoots.length > 0 ? checkFlowInventory(inventory, stackRoots) : new Map();

      const flowResults: {
        id: string;
        scope: ReflexScope;
        path: string;
        reachable: number;
        transitions: number;
        warnings: string[];
        reportLines: string[];
      }[] = [];

      for (const flow of targetFlows) {
        const key = `${flow.scope}/${flow.id}`;
        const report = stackReports.get(key) ?? (flow.params?.length ? undefined : checkFlow(flow));
        if (!report) continue;
        for (const err of report.errors) {
          errors.push({ code: err.code, file: flow.path, message: err.message });
        }
        flowResults.push({
          id: flow.id,
          scope: flow.scope,
          path: flow.path,
          reachable: report.reachable,
          transitions: report.transitions,
          warnings: report.warnings,
          reportLines: flowReport(flow.path, { flow, check: report }),
        });
      }

      if (errors.length > 0) {
        if (args.json) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: false,
                exitCode: 1,
                checked: checkedFiles.length,
                rules: checkedRules.length,
                flows: flowResults.map(({ reportLines: _r, ...rest }) => rest),
                errors,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          for (const fr of flowResults) {
            io.stdout(`${fr.reportLines.join("\n")}\n`);
          }
          for (const err of errors) {
            io.stderr(`reflex check: [${err.code}] ${err.file ? `${err.file}: ` : ""}${err.message}\n`);
          }
        }
        return 1;
      }

      if (args.json) {
        emitJson(io, {
          checked: checkedFiles.length,
          rules: checkedRules,
          flows: flowResults.map(({ reportLines: _r, ...rest }) => rest),
        });
        return 0;
      }

      const lines: string[] = [];
      for (const fr of flowResults) {
        lines.push(...fr.reportLines);
        lines.push(`  ${fr.scope}/${fr.id}: reachable ${fr.reachable}, transitions ${fr.transitions}`);
      }
      lines.push(
        `reflex check: ok — ${checkedFiles.length} file(s) checked (${checkedRules.length} rule(s), ${targetFlows.length} flow(s)), clean`,
      );
      io.stdout(`${lines.join("\n")}\n`);
      return 0;
    },
  });
}

function isRegularFile(file: string): boolean {
  try {
    const st = lstatSync(file);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function compareSegments(
  a: { name: string; parsed: { rotated: boolean; ts?: number; seq?: number } },
  b: { name: string; parsed: { rotated: boolean; ts?: number; seq?: number } },
): number {
  if (a.parsed.rotated !== b.parsed.rotated) return a.parsed.rotated ? -1 : 1;
  if (a.parsed.rotated && (a.parsed.ts !== b.parsed.ts || a.parsed.seq !== b.parsed.seq)) {
    return a.parsed.ts !== b.parsed.ts
      ? (a.parsed.ts ?? 0) - (b.parsed.ts ?? 0)
      : (a.parsed.seq ?? 0) - (b.parsed.seq ?? 0);
  }
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function collectJsonlFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...collectJsonlFiles(full));
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

function registerReport(registry: CliRegistry): void {
  registry.register({
    name: "report",
    summary: "Summarize rule fires, overrides, holdout outcomes, and flow run metrics",
    usage: "reflex report [dir] [--home <dir>] [--project <dir-or-key>] [--log-dir <dir>] [--since <ISO>] [--followup <regex>] [--json]",
    options: [
      { name: "home", type: "string", valueName: "<dir>", description: "Reflex home directory (default: REFLEX_HOME)." },
      { name: "project", type: "string", valueName: "<dir-or-key>", description: "Filter to one project directory or 12-hex log key." },
      { name: "log-dir", type: "string", valueName: "<dir>", description: "Scan an exported directory of JSONL logs recursively." },
      { name: "since", type: "string", valueName: "<ISO>", description: "Include events at or after ISO-8601 timestamp." },
      { name: "followup", type: "string", valueName: "<regex>", description: "Regex counting follow-up matches after delivered stop blocks." },
    ],
    examples: [
      "reflex report --project . --json",
      "reflex report --since 2026-11-01T00:00:00Z --json",
    ],
    run(args, io) {
      const home = args.getString("home")
        ? resolve(io.cwd, args.getString("home")!)
        : resolveReflexHome(io.env);
      const rawProject = args.getString("project");
      const logDir = args.getString("log-dir") ? resolve(io.cwd, args.getString("log-dir")!) : undefined;
      const sinceRaw = args.getString("since");
      const followupRaw = args.getString("followup");
      const posDir = args.positionals[0];

      if (logDir !== undefined && (rawProject !== undefined || posDir !== undefined)) {
        throw new CliError(2, {
          code: "MUTUALLY_EXCLUSIVE_FLAGS",
          message: "--log-dir and --project are mutually exclusive",
        });
      }
      if (rawProject !== undefined && posDir !== undefined) {
        throw new CliError(2, {
          code: "MUTUALLY_EXCLUSIVE_FLAGS",
          message: "Pass either positional [dir] or --project, not both",
        });
      }

      let followup: RegExp | null = null;
      if (followupRaw !== undefined) {
        try {
          followup = new RegExp(followupRaw);
        } catch (err) {
          throw new CliError(2, {
            code: "INVALID_REGEX",
            message: `Invalid --followup regex (${err instanceof Error ? err.message : String(err)})`,
          });
        }
      }

      let since: number | null = null;
      if (sinceRaw !== undefined) {
        since = Date.parse(sinceRaw);
        if (Number.isNaN(since)) {
          throw new CliError(2, {
            code: "INVALID_SINCE",
            message: `Invalid --since timestamp "${sinceRaw}"; expected ISO 8601`,
          });
        }
      }

      const logRoot = join(home, "log");
      let streams: { prefix: string; files: string[] }[] = [];
      const projectArg = rawProject ?? posDir;

      if (logDir !== undefined) {
        if (!existsSync(logDir)) {
          throw new CliError(2, {
            code: "NOT_FOUND",
            file: logDir,
            message: `No such log directory (${logDir})`,
          });
        }
        const groups = new Map<string, { name: string; file: string; parsed: NonNullable<ReturnType<typeof parseLogFilename>> }[]>();
        for (const file of collectJsonlFiles(logDir).sort()) {
          const name = basename(file);
          const parsed = parseLogFilename(name);
          if (!parsed) continue;
          const relDir = relative(logDir, dirname(file));
          const prefix = relDir === "" || relDir === "." ? `${parsed.key}.jsonl` : join(relDir, `${parsed.key}.jsonl`);
          const list = groups.get(prefix);
          const seg = { name, file, parsed };
          if (list) list.push(seg);
          else groups.set(prefix, [seg]);
        }
        streams = [...groups.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([prefix, segs]) => ({ prefix, files: segs.sort(compareSegments).map((s) => s.file) }));
      } else if (projectArg !== undefined) {
        const directKey = projectArg.endsWith(".jsonl") ? projectArg.slice(0, -6) : projectArg;
        const directSegs = existsSync(logRoot)
          ? readdirSync(logRoot, { withFileTypes: true })
              .filter((e) => !e.isSymbolicLink() && isRegularFile(join(logRoot, e.name)))
              .map((e) => ({ name: e.name, parsed: parseLogFilename(e.name) }))
              .filter((s): s is { name: string; parsed: NonNullable<ReturnType<typeof parseLogFilename>> } =>
                Boolean(s.parsed && s.parsed.key === directKey),
              )
              .sort(compareSegments)
          : [];
        if (directSegs.length > 0) {
          streams = [{ prefix: `${directKey}.jsonl`, files: directSegs.map((s) => join(logRoot, s.name)) }];
        } else {
          const resolvedKey = /^[0-9a-f]{12}$/i.test(directKey)
            ? directKey.toLowerCase()
            : resolveProject(resolve(io.cwd, projectArg)).key;
          const segs = existsSync(logRoot)
            ? readdirSync(logRoot, { withFileTypes: true })
                .filter((e) => !e.isSymbolicLink() && isRegularFile(join(logRoot, e.name)))
                .map((e) => ({ name: e.name, parsed: parseLogFilename(e.name) }))
                .filter((s): s is { name: string; parsed: NonNullable<ReturnType<typeof parseLogFilename>> } =>
                  Boolean(s.parsed && s.parsed.key === resolvedKey),
                )
                .sort(compareSegments)
            : [];
          if (segs.length > 0) {
            streams = [{ prefix: `${resolvedKey}.jsonl`, files: segs.map((s) => join(logRoot, s.name)) }];
          }
        }
      } else if (existsSync(logRoot)) {
        const groups = new Map<string, { name: string; file: string; parsed: NonNullable<ReturnType<typeof parseLogFilename>> }[]>();
        for (const e of readdirSync(logRoot, { withFileTypes: true })) {
          if (e.isSymbolicLink()) continue;
          const file = join(logRoot, e.name);
          if (!isRegularFile(file)) continue;
          const parsed = parseLogFilename(e.name);
          if (!parsed) continue;
          const list = groups.get(parsed.key);
          const seg = { name: e.name, file, parsed };
          if (list) list.push(seg);
          else groups.set(parsed.key, [seg]);
        }
        streams = [...groups.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, segs]) => ({ prefix: `${key}.jsonl`, files: segs.sort(compareSegments).map((s) => s.file) }));
      }

      const ctx = loadProjectContext(
        projectArg && existsSync(resolve(io.cwd, projectArg)) ? resolve(io.cwd, projectArg) : io.cwd,
        io.env,
      );
      const minSamples = ctx.config.outcomeMinSamples;
      const outcomeRows: LogRow[] = [];
      const flowRows: LogRow[] = [];
      let outcomeIncomplete = false;

      const firstTok = (s: unknown): string => String(s ?? "").trim().split(/\s+/)[0] ?? "";
      const cmdOf = (r: LogRow): string =>
        r.kind === "tool" ? (r.command ?? r.path ?? r.tool ?? "") : "";

      type StatAcc = {
        id: string;
        hash: string;
        matches: number;
        delivered: number;
        shadow: number;
        ask: number;
        overrides: number;
        first: number;
        last: number;
        toolDeliv: number;
        toolOk: number;
        stopDeliv: number;
        stopCont: number;
        followupGiven: number;
        dup: Map<string, number>;
      };
      const stats = new Map<string, StatAcc>();
      const stat = (id: string, hash: string): StatAcc => {
        const k = `${id}|${hash}`;
        let s = stats.get(k);
        if (!s) {
          stats.set(
            k,
            (s = {
              id,
              hash,
              matches: 0,
              delivered: 0,
              shadow: 0,
              ask: 0,
              overrides: 0,
              first: 0,
              last: 0,
              toolDeliv: 0,
              toolOk: 0,
              stopDeliv: 0,
              stopCont: 0,
              followupGiven: 0,
              dup: new Map(),
            }),
          );
        }
        return s;
      };
      const see = (s: StatAcc, ts: number): void => {
        if (!s.first || ts < s.first) s.first = ts;
        if (ts > s.last) s.last = ts;
      };

      for (const stream of streams) {
        const prefix = stream.prefix;
        const rows: LogRow[] = [];
        for (const file of stream.files) {
          for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
            const t = line.trim();
            if (!t) continue;
            try {
              const r = JSON.parse(t) as LogRow;
              if (r && typeof r.ts === "number" && typeof r.kind === "string") rows.push(r);
              else outcomeIncomplete = true;
            } catch {
              outcomeIncomplete = true;
            }
          }
        }
        for (const row of rows) {
          try {
            checkRow(row);
            outcomeRows.push(
              "session" in row && typeof row.session === "string"
                ? ({ ...row, session: `${prefix}\u0000${row.session}` } as LogRow)
                : row,
            );
          } catch {
            outcomeIncomplete = true;
          }
        }

        let span = 0;
        const identities: Set<string>[] = [new Set()];
        const spans = rows.map((r) => {
          if (r.kind === "session") {
            span++;
            identities.push(new Set());
          }
          if ("session" in r && typeof r.session === "string" && r.session) identities[span]!.add(r.session);
          return span;
        });
        const sess = rows.map((r, i) => {
          const ids = identities[spans[i]!]!;
          const id =
            "session" in r && typeof r.session === "string" && r.session
              ? r.session
              : ids.size === 1
                ? ids.values().next().value!
                : null;
          return id === null ? `${prefix}:span:${spans[i]}` : `${prefix}:id:${id}`;
        });
        const kept = rows.map((r, i) => ({ r, s: sess[i]!, index: i })).filter(({ r }) => since === null || r.ts >= since);
        for (const k of kept) if (k.r.kind === "flow") flowRows.push(k.r);

        for (let i = 0; i < kept.length; i++) {
          const { r, s, index } = kept[i]!;
          if (r.kind === "fired") {
            const st = stat(r.reflex, r.hash);
            st.matches++;
            see(st, r.ts);
            if (r.shadow) st.shadow++;
            if (r.delivered) {
              st.delivered++;
              if ((typeof r.session === "string" && r.session) || identities[spans[index]!]!.size < 2) {
                st.dup.set(s, (st.dup.get(s) ?? 0) + 1);
              }
            }
            if (r.action === "ask") st.ask++;
            if (r.delivered && r.action === "block") {
              if (r.event === "tool") {
                st.toolDeliv++;
                let j = index - 1;
                while (j >= 0 && (rows[j]!.kind !== "tool" || sess[j] !== s)) j--;
                const blocked = j >= 0 ? firstTok(cmdOf(rows[j]!)) : "";
                let bad = false;
                let seen = 0;
                for (let k = i + 1; k < kept.length && seen < 3; k++) {
                  const t = kept[k]!;
                  if (t.r.kind !== "tool" || t.s !== s) continue;
                  seen++;
                  if (blocked && firstTok(cmdOf(t.r)) === blocked) {
                    bad = true;
                    break;
                  }
                }
                if (blocked && !bad) st.toolOk++;
              } else if (r.event === "stop") {
                st.stopDeliv++;
                let cont = false;
                let matched = false;
                for (let k = i + 1; k < kept.length; k++) {
                  const t = kept[k]!;
                  if (t.s !== s) continue;
                  const kind = t.r.kind;
                  if (!cont && (kind === "prompt" || kind === "tool")) cont = true;
                  if (followup && !matched) {
                    if (t.r.kind === "tool") matched = followup.test(String(t.r.command ?? ""));
                    else if (t.r.kind === "result" || t.r.kind === "prompt") matched = followup.test(String(t.r.text ?? ""));
                  }
                  if (cont && (!followup || matched)) break;
                }
                if (cont) st.stopCont++;
                if (matched) st.followupGiven++;
              }
            }
          } else if (r.kind === "override") {
            const st = stat(r.reflex, r.hash);
            st.overrides++;
            see(st, r.ts);
          }
        }
      }

      const outcomes = outcomeIncomplete ? new Map() : outcomesByHash(outcomeRows, undefined, since ?? undefined);
      const flows = flowRunStats(flowRows);
      const reflexes = [...stats.values()]
        .map((s) => {
          let sessions = 0;
          let extra = 0;
          for (const n of s.dup.values()) {
            if (n > 1) {
              sessions++;
              extra += n - 1;
            }
          }
          const outcome = outcomes.get(s.hash);
          return {
            id: s.id,
            hash: s.hash,
            matches: s.matches,
            delivered: s.delivered,
            shadow: s.shadow,
            ask: s.ask,
            overrides: s.overrides,
            firstTs: s.first || null,
            lastTs: s.last || null,
            toolBlocks: { delivered: s.toolDeliv, compliant: s.toolOk },
            stopBlocks: { delivered: s.stopDeliv, continued: s.stopCont },
            followupGiven: followup ? s.followupGiven : null,
            repeatedDeliveries: { sessions, extra },
            outcome: outcomeIncomplete
              ? null
              : {
                  ...(outcome ?? {
                    treated: { n: 0, recovered: 0 },
                    control: { n: 0, recovered: 0 },
                    followedOk: 0,
                    followedFail: 0,
                  }),
                  session_exposure: usageComparison(outcome, minSamples),
                },
          };
        })
        .sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0) || a.id.localeCompare(b.id) || a.hash.localeCompare(b.hash));

      if (args.json) {
        emitJson(io, {
          home,
          since: sinceRaw ?? null,
          projects: streams.length,
          outcomeIncomplete,
          reflexes,
          flows,
        });
        return 0;
      }

      const evidence = evidenceRows({
        projectRules: ctx.loaded.reflexes.filter((r) => r.scope === "project" && r.learned),
        harnessRules: ctx.loaded.reflexes.filter((r) => r.scope === "harness"),
        projectRows: outcomeRows,
        pool: undefined,
        config: ctx.config,
        root: ctx.project.root,
      });
      const lines: string[] = [
        `reflex report — ${streams.length} project log(s), ${reflexes.length} active/recorded rule(s)`,
        ...(reflexes.length === 0 ? [`_(no reflex rows under ${home})_`] : reportTable(evidence)),
        ...flowRunReportLines(flows),
      ];
      if (reflexes.length > 0 && evidence.length === 0) {
        lines.push(...reflexes.map((r) => `  ${r.id} (${r.hash.slice(0, 8)}): ${r.matches} match(es), ${r.delivered} delivered`));
      }
      if (outcomeIncomplete) lines.push("Outcome evidence unmeasured: an invalid log row made the pool incomplete.");
      io.stdout(`${lines.join("\n")}\n`);
      return 0;
    },
  });
}

function readProjectLogRows(home: string, key: string): LogRow[] {
  const res = readProjectLogs(home, key);
  if (res.err) {
    throw new CliError(1, { code: "LOG_READ_ERROR", message: res.err });
  }
  return res.rows;
}

function registerLearn(registry: CliRegistry): void {
  registry.register({
    name: "learn",
    summary: "Mine project logs for recurring patterns and apply permitted lifecycle transitions",
    usage: "reflex learn [dir] [--dir <path>] [--dry-run] [--yes] [--json]",
    options: [
      { name: "dir", type: "string", valueName: "<path>", description: "Project directory (default: cwd)." },
      { name: "dry-run", type: "boolean", description: "Preview mined proposals without writing rule files." },
      { name: "yes", short: "y", type: "boolean", description: "Confirm non-interactively." },
    ],
    examples: ["reflex learn . --dry-run --json", "reflex learn . --yes --json"],
    run(args, io) {
      const target = resolve(io.cwd, args.getString("dir") ?? args.positionals[0] ?? io.cwd);
      const dryRun = args.getBoolean("dry-run");
      const { home, project, config, loaded } = loadProjectContext(target, io.env);
      const rows = readProjectLogRows(home, project.key);
      const learnedDir = learnedDirOf(home, project.key, project.root, config.learnedInRepo);

      const proposals = review({
        reflexes: loaded.reflexes,
        rows,
        config,
        key: project.key,
        lane: laneIdOf(project.root),
        learnedDir,
        root: project.root,
      });

      if (dryRun) {
        if (args.json) {
          emitJson(io, {
            project: project.key,
            dryRun: true,
            proposals: proposals.map((p) => ({ kind: p.kind, path: p.path, reason: p.reason })),
            applications: [],
          });
        } else {
          io.stdout(
            proposals.length === 0
              ? "reflex learn: nothing to do\n"
              : `${proposals.map((p) => `would ${p.kind} ${p.path}: ${p.reason}`).join("\n")}\n`,
          );
        }
        return 0;
      }

      const activeCount = loaded.reflexes.filter((r) => r.scope === "project" && r.state === "active").length;
      const applications = autoApply(proposals, config, project.root, home, learnedDir, {
        maxActive: config.maxActive,
        activeCount,
      });
      let log: ReturnType<typeof openLog> | undefined;
      for (const a of applications) {
        const tomb = verdictRow(a.proposal, a.outcome, { root: project.root });
        if (tomb) (log ??= openLog(home, project.key)).append(tomb);
      }

      if (args.json) {
        emitJson(io, {
          project: project.key,
          dryRun: false,
          proposals: proposals.map((p) => ({ kind: p.kind, path: p.path, reason: p.reason })),
          applications: applications.map((a) => ({
            kind: a.proposal.kind,
            path: a.proposal.path,
            status: a.outcome.status,
            approved: a.approved,
            ...(a.trustError ? { trustError: a.trustError } : {}),
            ...(a.outcome.status !== "applied" ? { reason: a.outcome.reason } : {}),
          })),
        });
        return 0;
      }

      if (applications.length === 0 && proposals.length === 0) {
        io.stdout("reflex learn: nothing to do\n");
        return 0;
      }
      const lines = applications.map((a) => {
        const id = a.proposal.kind === "create" ? basename(a.proposal.path) : a.proposal.reflex.id;
        return a.outcome.status === "applied"
          ? `applied ${a.proposal.kind} ${id}: ${a.proposal.reason}`
          : `${a.outcome.status} ${a.proposal.kind} ${id}: ${a.outcome.reason}`;
      });
      io.stdout(`${lines.join("\n")}\n`);
      return 0;
    },
  });
}

function registerReview(registry: CliRegistry): void {
  registry.register({
    name: "review",
    summary: "List or apply pending rule promotions, demotions, deletions, and distill answers",
    usage: "reflex review [dir] [--dir <path>] [--yes] [--dry-run] [--apply <n|all>] [--json]",
    options: [
      { name: "dir", type: "string", valueName: "<path>", description: "Project directory (default: cwd)." },
      { name: "yes", short: "y", type: "boolean", description: "Apply proposals non-interactively." },
      { name: "dry-run", type: "boolean", description: "Preview proposals without modifying files." },
      { name: "apply", type: "string", valueName: "<n|all>", description: "1-based proposal index or 'all' (requires --yes)." },
    ],
    examples: ["reflex review . --json", "reflex review . --yes --json"],
    run(args, io) {
      const target = resolve(io.cwd, args.getString("dir") ?? args.positionals[0] ?? io.cwd);
      const dryRun = args.getBoolean("dry-run");
      const yes = args.getBoolean("yes");
      const applySel = args.getString("apply");

      if (applySel !== undefined && applySel !== "all" && !/^[1-9]\d*$/.test(applySel)) {
        throw new CliError(2, {
          code: "INVALID_FLAG_VALUE",
          message: `Invalid --apply value "${applySel}"; expected a positive integer or "all"`,
        });
      }
      if (applySel !== undefined && !yes) {
        throw new CliError(2, {
          code: "MISSING_REQUIRED_FLAG",
          message: "--apply requires --yes to apply proposals non-interactively",
          hint: `Re-run with --yes --apply ${applySel} (or omit --apply to preview proposals).`,
        });
      }

      const { home, project, config, loaded } = loadProjectContext(target, io.env);
      const rows = readProjectLogRows(home, project.key);
      const learnedDir = learnedDirOf(home, project.key, project.root, config.learnedInRepo);
      const harnessDir = join(home, "learned", "_harness");

      const projectProposals = review({
        reflexes: loaded.reflexes,
        rows,
        config,
        key: project.key,
        lane: laneIdOf(project.root),
        learnedDir,
        root: project.root,
      });

      const harness = reviewHarness(home, loaded.reflexes, config);
      const distillProblems = [...harness.problems];
      const distillPath = join(home, "distill", `${project.key}.json`);
      const distillProposals: Proposal[] = [];
      if (existsSync(distillPath)) {
        try {
          if (statSync(distillPath).size > 256 * 1024) {
            distillProblems.push("project distill answer exceeds 256 KiB");
          } else {
            const answer = distilled(
              readFileSync(distillPath, "utf8"),
              clusters(rows, { root: project.root, existing: loaded.reflexes }),
              {
                learnedDir,
                key: project.key,
                existing: loaded.reflexes,
                rows,
                lane: laneIdOf(project.root),
                rejectedRoot: config.learnedInRepo ? project.root : undefined,
                root: project.root,
              },
            );
            distillProblems.push(...answer.problems);
            distillProposals.push(...answer.proposals);
          }
        } catch (err) {
          distillProblems.push(`project distill answer could not be read: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const seen = new Set<string>();
      const allProposals: { proposal: Proposal; isHarness: boolean }[] = [];
      for (const p of [...projectProposals, ...distillProposals]) {
        if (seen.has(p.path)) continue;
        seen.add(p.path);
        allProposals.push({ proposal: p, isHarness: false });
      }
      for (const p of harness.proposals) {
        if (seen.has(p.path)) continue;
        seen.add(p.path);
        allProposals.push({ proposal: p, isHarness: true });
      }

      const shouldApply = yes && !dryRun;
      let selected = allProposals;
      if (applySel !== undefined && applySel !== "all") {
        const idx = Number(applySel) - 1;
        if (idx < 0 || idx >= allProposals.length) {
          throw new CliError(2, {
            code: "INVALID_FLAG_VALUE",
            message: `--apply ${applySel} is out of range (1..${allProposals.length})`,
          });
        }
        selected = [allProposals[idx]!];
      }

      const results: { kind: string; path: string; outcome: ApplyOutcome; approved: boolean }[] = [];
      let log: ReturnType<typeof openLog> | undefined;
      if (shouldApply) {
        for (const item of selected) {
          const outcome = applyProposal(item.proposal, {
            root: project.root,
            learnedDir,
            harnessDir,
          });
          let approved = outcome.status === "applied" && (outcome.hash === undefined || item.isHarness);
          if (outcome.status === "applied" && outcome.hash && !item.isHarness) {
            try {
              trustHashes(home, [outcome.hash]);
              approved = true;
            } catch {
              approved = false;
            }
          }
          const tomb = verdictRow(item.proposal, outcome, { root: project.root });
          if (tomb) (log ??= openLog(home, project.key)).append(tomb);
          results.push({ kind: item.proposal.kind, path: item.proposal.path, outcome, approved });
        }
      }

      if (args.json) {
        emitJson(io, {
          project: project.key,
          dryRun: !shouldApply,
          proposals: allProposals.map((x, i) => ({
            index: i + 1,
            kind: x.proposal.kind,
            path: x.proposal.path,
            reason: x.proposal.reason,
            harness: x.isHarness,
          })),
          distillProblems,
          harnessStats: harness.stats,
          results,
        });
        return 0;
      }

      const lines: string[] = [...harness.stats];
      if (distillProblems.length > 0) {
        lines.push(`distill rejected entries:\n${distillProblems.join("\n")}`);
      }
      if (allProposals.length === 0) {
        lines.push("reflex review: no proposals");
      } else if (!shouldApply) {
        lines.push(
          ...allProposals.map((x, i) => `${i + 1}. ${x.proposal.kind} ${basename(x.proposal.path)}: ${x.proposal.reason}`),
          "Run with --yes (or --yes --apply <n|all>) to apply.",
        );
      } else {
        lines.push(
          ...results.map((r) => `${r.outcome.status} ${r.kind} ${basename(r.path)}${r.outcome.status !== "applied" ? `: ${r.outcome.reason}` : ""}`),
        );
      }
      io.stdout(`${lines.join("\n")}\n`);
      return 0;
    },
  });
}

function registerDistill(registry: CliRegistry): void {
  registry.register({
    name: "distill",
    summary: "Cluster recurring failure signatures and emit a distillation brief",
    usage: "reflex distill [harness|dir] [--harness] [--dir <path>] [--out <file>] [--json]",
    options: [
      { name: "harness", type: "boolean", description: "Pool failures across all projects for harness rules." },
      { name: "dir", type: "string", valueName: "<path>", description: "Project directory (default: cwd)." },
      { name: "out", type: "string", valueName: "<file>", description: "Target answer file path referenced in the brief." },
    ],
    examples: ["reflex distill --json", "reflex distill harness --json"],
    run(args, io) {
      const pos = args.positionals[0];
      const isHarness = args.getBoolean("harness") || pos === "harness";
      const target = resolve(io.cwd, args.getString("dir") ?? (!isHarness && pos ? pos : io.cwd));
      const { home, project, config, loaded } = loadProjectContext(target, io.env);

      let rows: LogRow[];
      if (isHarness) {
        const pool = readPool(home);
        if (pool.errors.length > 0) {
          throw new CliError(1, {
            code: "INCOMPLETE_POOL",
            message: `Incomplete evidence pool: ${pool.errors.join("; ")}`,
          });
        }
        rows = pool.rows;
      } else {
        rows = readProjectLogs(home, project.key).rows;
      }

      const list = clusters(rows, {
        root: isHarness ? undefined : project.root,
        existing: isHarness ? loaded.reflexes.filter((r) => r.scope !== "project") : loaded.reflexes,
      });

      const answerPath = args.getString("out")
        ? resolve(io.cwd, args.getString("out")!)
        : isHarness
          ? join(home, "distill", "_harness.json")
          : join(home, "distill", `${project.key}.json`);

      if (list.length === 0) {
        if (args.json) {
          emitJson(io, { harness: isHarness, answerPath, clusters: [], brief: null });
        } else {
          io.stdout("reflex distill: no uncovered recurring failures\n");
        }
        return 0;
      }

      const text = brief(list, answerPath, isHarness);
      if (args.json) {
        emitJson(io, { harness: isHarness, answerPath, clusters: list, brief: text });
      } else {
        io.stdout(`${text}\n`);
      }
      return 0;
    },
  });
}

function registerGlobal(registry: CliRegistry): void {
  registry.register({
    name: "global",
    summary: "Propose or promote cross-project winning rules into <home>/packs/learned",
    usage: "reflex global [dir] [--dir <path>] [--yes] [--dry-run] [--json]",
    options: [
      { name: "dir", type: "string", valueName: "<path>", description: "Project directory (default: cwd)." },
      { name: "yes", short: "y", type: "boolean", description: "Publish proposals to <home>/packs/learned." },
      { name: "dry-run", type: "boolean", description: "Preview proposals without publishing." },
    ],
    examples: ["reflex global --json", "reflex global --yes --json"],
    run(args, io) {
      const target = resolve(io.cwd, args.getString("dir") ?? args.positionals[0] ?? io.cwd);
      const dryRun = args.getBoolean("dry-run");
      const yes = args.getBoolean("yes");
      const { home, config, loaded } = loadProjectContext(target, io.env);

      const proposals = globalProposals({ home, config, existing: loaded.reflexes });
      const shouldApply = yes && !dryRun;
      const outcomes = shouldApply
        ? proposals.map((p) => ({ path: p.path, outcome: applyGlobal(p, home) }))
        : [];

      if (args.json) {
        emitJson(io, {
          home,
          targetDir: globalDir(home),
          dryRun: !shouldApply,
          proposals: proposals.map((p) => ({ kind: p.kind, path: p.path, reason: p.reason })),
          outcomes,
        });
        return 0;
      }

      if (proposals.length === 0) {
        io.stdout("reflex global: no rule has beaten its holdout in 2+ projects\n");
        return 0;
      }
      if (!shouldApply) {
        io.stdout(
          [
            ...proposals.map((p, i) => `${i + 1}. ${basename(p.path)}: ${p.reason}`),
            "Run with --yes to publish to packs/learned.",
          ].join("\n") + "\n",
        );
        return 0;
      }
      io.stdout(
        outcomes.map((o) => `${o.outcome.status} ${basename(o.path)}${o.outcome.status !== "applied" ? `: ${o.outcome.reason}` : ""}`).join("\n") + "\n",
      );
      return 0;
    },
  });
}

function registerExport(registry: CliRegistry): void {
  registry.register({
    name: "export",
    summary: "Export closed-UTC-day anonymized EvidenceExportV1 envelopes",
    usage: "reflex export --day YYYY-MM-DD (--out <file> | --out-dir <dir>) [--home <dir>] [--json]",
    options: [
      { name: "day", type: "string", valueName: "<YYYY-MM-DD>", description: "Closed UTC day to export (required)." },
      { name: "home", type: "string", valueName: "<dir>", description: "Reflex home directory (default: REFLEX_HOME)." },
      { name: "out", type: "string", valueName: "<file>", description: "Write single EvidenceExportV1 envelope to <file> (mode 0600)." },
      { name: "out-dir", type: "string", valueName: "<dir>", description: "Write one JSON file per project/runtime envelope under <dir>." },
    ],
    examples: [
      "reflex export --day 2026-11-28 --out ./evidence-v1.json --json",
      "reflex export --day 2026-11-28 --out-dir ./evidence/",
    ],
    run(args, io) {
      const day = args.getString("day");
      const out = args.getString("out");
      const outDir = args.getString("out-dir");
      const home = args.getString("home")
        ? resolve(io.cwd, args.getString("home")!)
        : resolveReflexHome(io.env);

      if (!day) {
        throw new CliError(2, {
          code: "MISSING_REQUIRED_FLAG",
          message: "--day YYYY-MM-DD is required",
          hint: "Example: reflex export --day 2026-11-28 --out evidence.json",
        });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        throw new CliError(2, {
          code: "INVALID_DAY",
          message: `Invalid --day "${day}"; expected YYYY-MM-DD`,
        });
      }
      const parsedStart = Date.parse(`${day}T00:00:00.000Z`);
      if (!Number.isFinite(parsedStart) || new Date(parsedStart).toISOString().slice(0, 10) !== day) {
        throw new CliError(2, {
          code: "INVALID_DAY",
          message: `Invalid calendar date for --day "${day}"`,
        });
      }
      if (Boolean(out) === Boolean(outDir)) {
        throw new CliError(2, {
          code: "INVALID_OUTPUT_TARGET",
          message: "Specify exactly one of --out <file> or --out-dir <dir>",
        });
      }

      let envelopes;
      try {
        envelopes = exportHome(home, day);
      } catch (err) {
        throw new CliError(1, {
          code: "EXPORT_ERROR",
          message: err instanceof Error ? err.message : String(err),
        });
      }

      const written: string[] = [];
      if (out) {
        if (envelopes.length !== 1) {
          throw new CliError(1, {
            code: "ENVELOPE_COUNT_MISMATCH",
            message: `--out requires exactly one envelope (found ${envelopes.length}); use --out-dir instead`,
          });
        }
        const outPath = resolve(io.cwd, out);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, `${canonicalEvidence(envelopes[0]!)}\n`, { mode: 0o600 });
        written.push(outPath);
      } else {
        const dirPath = resolve(io.cwd, outDir!);
        mkdirSync(dirPath, { recursive: true, mode: 0o700 });
        for (const e of envelopes) {
          const filePath = join(dirPath, `${e.host}-${e.runtime}-${e.project_key_hash}-${day}.json`);
          writeFileSync(filePath, `${canonicalEvidence(e)}\n`, { mode: 0o600 });
          written.push(filePath);
        }
      }

      if (args.json) {
        emitJson(io, { day, home, count: envelopes.length, files: written });
      } else {
        io.stdout(`reflex export: wrote ${written.length} envelope(s) for ${day}\n`);
      }
      return 0;
    },
  });
}

export function registerCoreCommands(registry: CliRegistry): void {
  registerStatus(registry);
  registerDoctorCommand(registry);
  registerTrust(registry);
  registerPauseResume(registry);
  registerCheck(registry);
  registerReport(registry);
  registerLearn(registry);
  registerReview(registry);
  registerDistill(registry);
  registerGlobal(registry);
  registerExport(registry);
}
