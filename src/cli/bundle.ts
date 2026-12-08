// Agent bundle CLI commands: `reflex bundle build`, `reflex bundle verify`, `reflex bundle inspect`.
import { resolve } from "node:path";
import {
  buildAgentBundle,
  BUNDLE_HOSTS,
  BundleError,
  type BundleHostName,
  type BundleIssue,
  inspectAgentBundle,
  verifyAgentBundle,
} from "../bundle/index.ts";
import { distDir } from "./project.ts";
import { CliError, type CliErrorDetail, type CliRegistry, emitJson } from "./registry.ts";

function toCliErrorDetail(issue: BundleIssue): CliErrorDetail {
  return {
    code: issue.code,
    ...(issue.file !== undefined ? { file: issue.file } : {}),
    message: issue.message,
    ...(issue.hint !== undefined ? { hint: issue.hint } : {}),
  };
}

function rethrowBundleError(err: unknown): never {
  if (err instanceof BundleError) {
    throw new CliError(err.exitCode, err.issues.map(toCliErrorDetail));
  }
  if (err instanceof CliError) throw err;
  throw new CliError(1, {
    code: "BUNDLE_ERROR",
    message: err instanceof Error ? err.message : String(err),
  });
}

function parseHostsOption(raw: string | undefined): BundleHostName[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new CliError(2, {
      code: "INVALID_OPTION",
      message: `Empty --host list (expected one or more of: ${BUNDLE_HOSTS.join(", ")})`,
    });
  }
  const out: BundleHostName[] = [];
  for (const part of parts) {
    if (!(BUNDLE_HOSTS as readonly string[]).includes(part)) {
      throw new CliError(2, {
        code: "INVALID_HOST",
        message: `Unsupported bundle host "${part}" (expected one of: ${BUNDLE_HOSTS.join(", ")})`,
      });
    }
    const typed = part as BundleHostName;
    if (!out.includes(typed)) out.push(typed);
  }
  return out;
}

export function registerBundleCommands(registry: CliRegistry): void {
  registry.register({
    name: "bundle build",
    summary: "Assemble a portable, self-contained Reflex agent folder from an agent.json blueprint.",
    usage: "reflex bundle build <source> --out <dir> [--host <h1,h2>] [--force] [--dry-run] [--json]",
    options: [
      { name: "out", short: "o", type: "string", valueName: "<dir>", description: "Target directory for the built drop-in agent folder." },
      { name: "host", type: "string", valueName: "<hosts>", description: `Comma-separated hosts to wire (${BUNDLE_HOSTS.join(", ")}).` },
      { name: "force", type: "boolean", description: "Allow writing into a non-empty output directory." },
      { name: "dry-run", type: "boolean", description: "Validate manifest and source files without writing output." },
    ],
    examples: [
      "reflex bundle build ./my-agent --out ./agent-bundle",
      "reflex bundle build ./my-agent --out ./agent-bundle --host claude-code,codex --json",
    ],
    run: async (args, io) => {
      if (args.positionals.length === 0) {
        throw new CliError(2, {
          code: "MISSING_ARGUMENT",
          message: "Missing required <source> directory or agent.json path",
          hint: "Usage: reflex bundle build <source> --out <dir> [--host <h1,h2>] [--force] [--dry-run] [--json]",
        });
      }
      if (args.positionals.length > 1) {
        throw new CliError(2, {
          code: "TOO_MANY_ARGUMENTS",
          message: `Unexpected positional argument "${args.positionals[1]}"`,
        });
      }
      const outFlag = args.getString("out");
      if (!outFlag) {
        throw new CliError(2, {
          code: "MISSING_OPTION",
          message: "Missing required --out <dir> option",
          hint: "Specify an output directory for the drop-in agent folder.",
        });
      }
      const hosts = parseHostsOption(args.getString("host"));
      const source = resolve(io.cwd, args.positionals[0]!);
      const outDir = resolve(io.cwd, outFlag);
      try {
        const res = await buildAgentBundle({
          source,
          outDir,
          distDir: distDir(),
          ...(hosts ? { hosts } : {}),
          force: args.getBoolean("force"),
          dryRun: args.getBoolean("dry-run"),
        });
        if (args.json) {
          emitJson(io, { ...res });
          return 0;
        }
        const prefix = res.dryRun ? "[dry-run] " : "";
        io.stdout(
          `${prefix}Built Reflex agent bundle "${res.displayName}" (${res.name})\n` +
            `  output:   ${res.outDir}\n` +
            `  hosts:    ${res.hosts.join(", ")}\n` +
            (res.defaultKind ? `  role:     ${res.defaultKind}\n` : "") +
            `  packs:    ${res.packs.join(", ") || "none"}\n` +
            `  skills:   ${res.skills.join(", ") || "none"}\n` +
            (res.dryRun ? "" : `  loaded:   ${res.rulesCount} rule(s), ${res.flowsCount} flow(s), ${res.filesWritten.length} file(s)\n`),
        );
        return 0;
      } catch (err) {
        rethrowBundleError(err);
      }
    },
  });

  registry.register({
    name: "bundle verify",
    summary: "Verify a built Reflex agent bundle folder (checksums, hooks, rules, flows E1-E7, profiles, paired skills).",
    usage: "reflex bundle verify [dir] [--json]",
    options: [],
    examples: [
      "reflex bundle verify ./agent-bundle",
      "reflex bundle verify ./agent-bundle --json",
    ],
    run: (args, io) => {
      if (args.positionals.length > 1) {
        throw new CliError(2, {
          code: "TOO_MANY_ARGUMENTS",
          message: `Unexpected positional argument "${args.positionals[1]}"`,
        });
      }
      const dir = resolve(io.cwd, args.positionals[0] ?? ".");
      const res = verifyAgentBundle(dir);
      if (!res.ok) {
        throw new CliError(1, res.issues.map(toCliErrorDetail));
      }
      if (args.json) {
        emitJson(io, { ...res });
        return 0;
      }
      io.stdout(
        `Verified Reflex agent bundle "${res.displayName ?? res.name ?? dir}"\n` +
          `  dir:    ${res.dir}\n` +
          `  hosts:  ${res.hosts.join(", ")}\n` +
          (res.defaultKind ? `  role:   ${res.defaultKind}\n` : "") +
          `  packs:  ${res.packs.length} (${res.packs.join(", ") || "none"})\n` +
          `  skills: ${res.skills.length} (${res.skills.join(", ") || "none"})\n` +
          `  loaded: ${res.rulesCount} rule(s), ${res.flowsCount} flow(s)\n`,
      );
      return 0;
    },
  });

  registry.register({
    name: "bundle inspect",
    summary: "Inspect a built Reflex agent bundle's metadata, roles, packs, skills, agents, and tools.",
    usage: "reflex bundle inspect [dir] [--json]",
    options: [],
    examples: [
      "reflex bundle inspect ./agent-bundle",
      "reflex bundle inspect ./agent-bundle --json",
    ],
    run: (args, io) => {
      if (args.positionals.length > 1) {
        throw new CliError(2, {
          code: "TOO_MANY_ARGUMENTS",
          message: `Unexpected positional argument "${args.positionals[1]}"`,
        });
      }
      const dir = resolve(io.cwd, args.positionals[0] ?? ".");
      try {
        const res = inspectAgentBundle(dir);
        if (args.json) {
          emitJson(io, { ...res });
          return 0;
        }
        io.stdout(`${res.displayName} (${res.name})\n`);
        if (res.description) io.stdout(`  ${res.description}\n`);
        io.stdout(`  dir:     ${res.dir}\n`);
        io.stdout(`  hosts:   ${res.hosts.join(", ")}\n`);
        if (res.defaultKind) io.stdout(`  default: ${res.defaultKind}\n`);
        io.stdout(`  loaded:  ${res.rulesCount} rule(s), ${res.flowsCount} flow(s)\n`);
        if (res.roles.length > 0) {
          io.stdout("  roles:\n");
          for (const r of res.roles) {
            const writes = r.writeRoots === undefined ? "unbound" : r.writeRoots.length === 0 ? "none" : r.writeRoots.join(", ");
            const packs = r.packs ? r.packs.join(", ") : "all";
            io.stdout(`    - ${r.kind} (write: ${writes}; packs: ${packs})\n`);
          }
        }
        if (res.packs.length > 0) {
          io.stdout("  packs:\n");
          for (const p of res.packs) {
            const skillNote = p.pairsWithSkill ? ` [skill: ${p.pairsWithSkill}]` : "";
            io.stdout(`    - ${p.name}${p.version ? `@${p.version}` : ""} (${p.files} files)${skillNote}\n`);
          }
        }
        if (res.skills.length > 0) io.stdout(`  skills:  ${res.skills.join(", ")}\n`);
        if (res.agents.length > 0) io.stdout(`  agents:  ${res.agents.join(", ")}\n`);
        if (res.tools.length > 0) io.stdout(`  tools:   ${res.tools.join(", ")}\n`);
        return 0;
      } catch (err) {
        rethrowBundleError(err);
      }
    },
  });
}
