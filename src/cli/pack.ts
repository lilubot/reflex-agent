// Shareable pack CLI commands: `reflex add`, `reflex pack list`, `reflex pack verify`, `reflex pack remove`.
import { resolve } from "node:path";
import {
  addPack,
  listPacks,
  type PackFetcher,
  RegistryError,
  type RegistryIssue,
  removePacks,
  verifyPacks,
} from "../loop/registry.ts";
import { resolveReflexHome } from "./project.ts";
import { CliError, type CliErrorDetail, type CliIO, type CliOptionSpec, type CliRegistry, emitJson } from "./registry.ts";

const PACK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const HOME_OPTION: CliOptionSpec = {
  name: "home",
  type: "string",
  valueName: "<dir>",
  description: "Override Reflex home directory (default: REFLEX_HOME or ~/.reflex).",
};

function resolveTargetHome(homeFlag: string | undefined, io: CliIO): string {
  return homeFlag ? resolve(io.cwd, homeFlag) : resolveReflexHome(io.env);
}

function toCliErrorDetail(issue: RegistryIssue): CliErrorDetail {
  return {
    code: issue.code,
    ...(issue.file !== undefined ? { file: issue.file } : {}),
    ...(issue.line !== undefined ? { line: issue.line } : {}),
    message: issue.message,
    ...(issue.hint !== undefined ? { hint: issue.hint } : {}),
  };
}

function rethrowRegistryError(err: unknown): never {
  if (err instanceof RegistryError) {
    throw new CliError(err.exitCode, err.issues.map(toCliErrorDetail));
  }
  if (err instanceof CliError) {
    throw err;
  }
  throw new CliError(1, {
    code: "PACK_ERROR",
    message: err instanceof Error ? err.message : String(err),
  });
}

export function registerPackCommandsImpl(
  registry: CliRegistry,
  deps: { fetcher?: PackFetcher } = {},
): void {
  registry.register({
    name: "add",
    summary: "Install a built-in or shareable pack (enforces state: shadow for third-party sources).",
    usage: "reflex add <source> [--sha <sha>] [--ref <ref>] [--home <dir>] [--dry-run] [--yes] [--json]",
    options: [
      { name: "sha", type: "string", valueName: "<sha>", description: "Verify commit SHA (40 hex) or archive SHA-256 (64 hex)." },
      { name: "ref", type: "string", valueName: "<ref>", description: "Git branch, tag, or ref to check out." },
      HOME_OPTION,
      { name: "dry-run", type: "boolean", description: "Stage, validate, and preview installation without writing files." },
      { name: "yes", short: "y", type: "boolean", description: "Confirm non-interactive installation (default when non-TTY)." },
    ],
    examples: [
      "reflex add ship-director --json",
      "reflex add ship-director --dry-run --json",
      "reflex add github:owner/reflex-pack@v0.2.0 --yes --json",
      "reflex add file:///path/to/pack.git@<40-hex-sha> --json",
    ],
    run: async (args, io) => {
      if (args.positionals.length === 0) {
        throw new CliError(2, {
          code: "MISSING_ARGUMENT",
          message: "Missing required <source> argument",
          hint: 'Usage: reflex add <builtin|github:owner/repo[@ref]|file:///path.git|dir> [--dry-run] [--json]',
        });
      }
      if (args.positionals.length > 1) {
        throw new CliError(2, {
          code: "TOO_MANY_ARGUMENTS",
          message: `Unexpected extra argument "${args.positionals[1]}"`,
          hint: "Pass a single pack source to reflex add.",
        });
      }
      const home = resolveTargetHome(args.getString("home"), io);
      const dryRun = args.getBoolean("dry-run");
      try {
        const res = await addPack({
          home,
          source: args.positionals[0]!,
          cwd: io.cwd,
          sha: args.getString("sha"),
          ref: args.getString("ref"),
          dryRun,
          ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
        });

        if (args.json) {
          emitJson(io, {
            dryRun: res.dryRun,
            rootPack: res.rootPack,
            registryPath: res.registryPath,
            installed: res.installed,
          });
          return 0;
        }

        const verb = res.dryRun ? "Would install" : "Installed";
        for (const item of res.installed) {
          const scopeTag = item.thirdParty
            ? item.shadowForced
              ? "third-party, quarantined to state: shadow"
              : "third-party, state: shadow"
            : "built-in";
          io.stdout(`${verb} pack ${item.name}@${item.version} (${scopeTag})\n`);
          if (item.writtenFiles.length > 0) {
            io.stdout(`  files (${item.writtenFiles.length}): ${item.writtenFiles.join(", ")}\n`);
          }
          if (item.preservedFiles.length > 0) {
            io.stdout(`  preserved user-edited files: ${item.preservedFiles.join(", ")}\n`);
          }
          if (item.corpusCases > 0) {
            io.stdout(`  corpus verified: ${item.corpusCases} case(s)\n`);
          }
        }
        return 0;
      } catch (err) {
        rethrowRegistryError(err);
      }
    },
  });

  registry.register({
    name: "pack list",
    summary: "List installed packs and provenance status from <home>/registry.json.",
    usage: "reflex pack list [--home <dir>] [--json]",
    options: [HOME_OPTION],
    examples: [
      "reflex pack list",
      "reflex pack list --json",
    ],
    run: (args, io) => {
      if (args.positionals.length > 0) {
        throw new CliError(2, {
          code: "TOO_MANY_ARGUMENTS",
          message: `Unexpected positional argument "${args.positionals[0]}"`,
          hint: "Usage: reflex pack list [--home <dir>] [--json]",
        });
      }
      const home = resolveTargetHome(args.getString("home"), io);
      try {
        const res = listPacks(home);
        if (args.json) {
          emitJson(io, {
            home,
            registryPath: res.registryPath,
            packs: res.packs,
          });
          return 0;
        }
        if (res.packs.length === 0) {
          io.stdout("No packs installed.\n");
          return 0;
        }
        for (const p of res.packs) {
          const ver = p.version ? `@${p.version}` : "";
          const origin = p.source ? `${p.source.type}${p.thirdParty ? ", shadow" : ""}` : "unmanaged";
          io.stdout(`${p.name}${ver}  [${p.status}]  (${origin}, ${p.fileCount} files)\n`);
        }
        return 0;
      } catch (err) {
        rethrowRegistryError(err);
      }
    },
  });

  registry.register({
    name: "pack verify",
    summary: "Verify installed pack SHA-256 digests, manifests, dependencies, flows, and corpus.",
    usage: "reflex pack verify [name...] [--home <dir>] [--json]",
    options: [HOME_OPTION],
    examples: [
      "reflex pack verify --json",
      "reflex pack verify ship-director --json",
    ],
    run: (args, io) => {
      for (const name of args.positionals) {
        if (!PACK_NAME_RE.test(name)) {
          throw new CliError(2, {
            code: "INVALID_ARGUMENT",
            message: `Invalid pack name "${name}"`,
          });
        }
      }
      const home = resolveTargetHome(args.getString("home"), io);
      try {
        const res = verifyPacks(home, args.positionals);
        if (!res.ok) {
          throw new CliError(1, res.issues.map(toCliErrorDetail));
        }
        if (args.json) {
          emitJson(io, {
            home,
            verified: res.verified,
            issues: [],
          });
          return 0;
        }
        if (res.verified.length === 0) {
          io.stdout("No registered packs to verify.\n");
          return 0;
        }
        for (const item of res.verified) {
          io.stdout(
            `verified ${item.name}${item.version ? `@${item.version}` : ""}: ${item.filesChecked} file(s), ${item.rulesChecked} rule(s), ${item.flowsChecked} flow(s), ${item.corpusChecked} corpus case(s)\n`,
          );
        }
        return 0;
      } catch (err) {
        rethrowRegistryError(err);
      }
    },
  });

  registry.register({
    name: "pack remove",
    summary: "Remove installed pack(s), preserving any user-edited or untracked files.",
    usage: "reflex pack remove <name...> [--home <dir>] [--dry-run] [--yes] [--json]",
    options: [
      HOME_OPTION,
      { name: "dry-run", type: "boolean", description: "Preview removals and preserved user-edited files without deleting anything." },
      { name: "yes", short: "y", type: "boolean", description: "Confirm non-interactive removal (default when non-TTY)." },
    ],
    examples: [
      "reflex pack remove ship-director --dry-run --json",
      "reflex pack remove ship-director --yes --json",
    ],
    run: (args, io) => {
      if (args.positionals.length === 0) {
        throw new CliError(2, {
          code: "MISSING_ARGUMENT",
          message: "Missing required pack <name> argument",
          hint: "Usage: reflex pack remove <name...> [--dry-run] [--yes] [--json]",
        });
      }
      const home = resolveTargetHome(args.getString("home"), io);
      const dryRun = args.getBoolean("dry-run");
      try {
        const res = removePacks(home, args.positionals, { dryRun });
        if (args.json) {
          emitJson(io, {
            dryRun: res.dryRun,
            registryPath: res.registryPath,
            removed: res.removed,
          });
          return 0;
        }
        const verb = res.dryRun ? "Would remove" : "Removed";
        for (const item of res.removed) {
          io.stdout(`${verb} pack ${item.name}: ${item.removedFiles.length} file(s) removed`);
          if (item.preservedFiles.length > 0) {
            io.stdout(`, ${item.preservedFiles.length} user-edited file(s) preserved (${item.preservedFiles.join(", ")})`);
          }
          io.stdout("\n");
        }
        return 0;
      } catch (err) {
        rethrowRegistryError(err);
      }
    },
  });
}
