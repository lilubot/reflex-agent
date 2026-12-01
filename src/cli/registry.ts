// Zero-dependency CLI argument parser, command registry, help/version formatter, and JSON envelope emitter.

export interface CliErrorDetail {
  code: string;
  file?: string;
  line?: number;
  message: string;
  hint?: string;
}

export class CliError extends Error {
  readonly exitCode: 1 | 2;
  readonly errors: CliErrorDetail[];

  constructor(exitCode: 1 | 2, errors: CliErrorDetail | CliErrorDetail[]) {
    const list = Array.isArray(errors) ? errors : [errors];
    super(list[0]?.message ?? "CLI error");
    this.name = "CliError";
    this.exitCode = exitCode;
    this.errors = list;
  }
}

export interface CliOptionSpec {
  name: string;
  short?: string;
  type: "boolean" | "string";
  description: string;
  valueName?: string;
  choices?: readonly string[];
  repeatable?: boolean;
}

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinIsTTY?: boolean;
}

export interface CliParsedArgs {
  flags: Record<string, string | boolean | string[]>;
  positionals: string[];
  json: boolean;
  help: boolean;
  hasFlag: (name: string) => boolean;
  getString: (name: string) => string | undefined;
  getStrings: (name: string) => string[];
  getBoolean: (name: string) => boolean;
}

export interface CliCommand {
  name: string;
  aliases?: readonly string[];
  summary: string;
  usage: string;
  options?: readonly CliOptionSpec[];
  examples?: readonly string[];
  run: (args: CliParsedArgs, io: CliIO) => Promise<number | void> | number | void;
}

export const GLOBAL_OPTIONS: readonly CliOptionSpec[] = [
  { name: "json", type: "boolean", description: "Emit structured JSON ({ ok, ... }) to stdout." },
  { name: "help", short: "h", type: "boolean", description: "Show help for this command." },
];

export function emitJson(io: CliIO, payload: Record<string, unknown>): void {
  io.stdout(`${JSON.stringify({ ok: true, ...payload }, null, 2)}\n`);
}

export function emitError(io: CliIO, json: boolean, exitCode: 1 | 2, errors: readonly CliErrorDetail[]): number {
  if (json) {
    io.stdout(`${JSON.stringify({ ok: false, exitCode, errors }, null, 2)}\n`);
    return exitCode;
  }
  for (const err of errors) {
    const loc = err.file ? `${err.file}${err.line !== undefined ? `:${err.line}` : ""}: ` : "";
    io.stderr(`reflex: [${err.code}] ${loc}${err.message}\n`);
    if (err.hint) io.stderr(`  hint: ${err.hint}\n`);
  }
  return exitCode;
}

function isMissingFlagValue(token: string | undefined): boolean {
  if (token === undefined) return true;
  if (token === "--") return true;
  if (token.startsWith("--")) return true;
  if (token.startsWith("-") && token.length > 1 && !/^-\d/.test(token)) return true;
  return false;
}

export function parseCommandArgs(argv: readonly string[], specs: readonly CliOptionSpec[] = []): CliParsedArgs {
  const allSpecs = [...specs, ...GLOBAL_OPTIONS];
  const byLong = new Map<string, CliOptionSpec>();
  const byShort = new Map<string, CliOptionSpec>();
  for (const spec of allSpecs) {
    if (!byLong.has(spec.name)) byLong.set(spec.name, spec);
    if (spec.short && !byShort.has(spec.short)) byShort.set(spec.short, spec);
  }

  const flags: Record<string, string | boolean | string[]> = Object.create(null) as Record<string, string | boolean | string[]>;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  const setOption = (spec: CliOptionSpec, value: string | boolean): void => {
    if (spec.type === "boolean") {
      flags[spec.name] = Boolean(value);
      return;
    }
    const strVal = String(value);
    if (spec.choices && !spec.choices.includes(strVal)) {
      throw new CliError(2, {
        code: "INVALID_FLAG_VALUE",
        message: `Invalid value "${strVal}" for --${spec.name}`,
        hint: `Expected one of: ${spec.choices.join(", ")}`,
      });
    }
    if (spec.repeatable) {
      const prev = flags[spec.name];
      flags[spec.name] = Array.isArray(prev) ? [...prev, strVal] : [strVal];
    } else {
      flags[spec.name] = strVal;
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (afterDoubleDash) {
      positionals.push(tok);
      continue;
    }
    if (tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      const spec = byLong.get(name);
      if (!spec) {
        throw new CliError(2, {
          code: "UNKNOWN_FLAG",
          message: `Unknown option "--${name}"`,
          hint: "Run with --help to see supported options.",
        });
      }
      if (spec.type === "boolean") {
        if (eq >= 0) {
          const raw = tok.slice(eq + 1).toLowerCase();
          if (raw !== "true" && raw !== "false") {
            throw new CliError(2, {
              code: "INVALID_FLAG_VALUE",
              message: `Boolean option "--${name}" does not accept "${tok.slice(eq + 1)}"`,
            });
          }
          setOption(spec, raw === "true");
        } else {
          setOption(spec, true);
        }
        continue;
      }
      const val = eq >= 0 ? tok.slice(eq + 1) : argv[i + 1];
      if (eq < 0) {
        if (isMissingFlagValue(val)) {
          throw new CliError(2, {
            code: "MISSING_FLAG_VALUE",
            message: `Option "--${name}" requires a value`,
            hint: spec.valueName ? `Usage: --${name} ${spec.valueName}` : undefined,
          });
        }
        i++;
      } else if (val === "") {
        throw new CliError(2, {
          code: "MISSING_FLAG_VALUE",
          message: `Option "--${name}" requires a non-empty value`,
        });
      }
      setOption(spec, val!);
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      const shorts = tok.slice(1);
      for (let j = 0; j < shorts.length; j++) {
        const ch = shorts[j]!;
        const spec = byShort.get(ch);
        if (!spec) {
          throw new CliError(2, {
            code: "UNKNOWN_FLAG",
            message: `Unknown option "-${ch}"`,
            hint: "Run with --help to see supported options.",
          });
        }
        if (spec.type === "boolean") {
          setOption(spec, true);
        } else {
          const rest = shorts.slice(j + 1);
          const val = rest.length > 0 ? rest : argv[i + 1];
          if (rest.length === 0) {
            if (isMissingFlagValue(val)) {
              throw new CliError(2, {
                code: "MISSING_FLAG_VALUE",
                message: `Option "-${ch}" (--${spec.name}) requires a value`,
              });
            }
            i++;
          }
          setOption(spec, val!);
          break;
        }
      }
      continue;
    }
    positionals.push(tok);
  }

  return {
    flags,
    positionals,
    json: flags.json === true,
    help: flags.help === true,
    hasFlag: (name: string) => Object.hasOwn(flags, name),
    getString: (name: string) => {
      const v = flags[name];
      return typeof v === "string" ? v : Array.isArray(v) ? v[v.length - 1] : undefined;
    },
    getStrings: (name: string) => {
      const v = flags[name];
      return Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
    },
    getBoolean: (name: string) => flags[name] === true,
  };
}

export function formatCommandHelp(cmd: CliCommand): string {
  const lines: string[] = [
    `reflex ${cmd.name} — ${cmd.summary}`,
    "",
    "Usage:",
    `  ${cmd.usage}`,
  ];
  const opts = [...(cmd.options ?? []), ...GLOBAL_OPTIONS];
  const deduped: CliOptionSpec[] = [];
  const seen = new Set<string>();
  for (const o of opts) {
    if (seen.has(o.name)) continue;
    seen.add(o.name);
    deduped.push(o);
  }
  if (deduped.length > 0) {
    lines.push("", "Options:");
    const lefts = deduped.map((o) => {
      const shortPart = o.short ? `-${o.short}, ` : "    ";
      const valPart = o.type === "string" ? ` ${o.valueName ?? `<${o.name}>`}` : "";
      return `  ${shortPart}--${o.name}${valPart}`;
    });
    const width = Math.max(...lefts.map((l) => l.length), 24);
    for (let i = 0; i < deduped.length; i++) {
      const o = deduped[i]!;
      const choices = o.choices ? ` [${o.choices.join("|")}]` : "";
      lines.push(`${lefts[i]!.padEnd(width + 2)}${o.description}${choices}`);
    }
  }
  if (cmd.examples && cmd.examples.length > 0) {
    lines.push("", "Examples:");
    for (const ex of cmd.examples) lines.push(`  ${ex}`);
  }
  return `${lines.join("\n")}\n`;
}

export class CliRegistry {
  private readonly commands = new Map<string, CliCommand>();
  private readonly aliasMap = new Map<string, string>();
  readonly version: string;

  constructor(version: string) {
    this.version = version;
  }

  register(cmd: CliCommand): void {
    this.commands.set(cmd.name, cmd);
    for (const alias of cmd.aliases ?? []) {
      this.aliasMap.set(alias, cmd.name);
    }
  }

  list(): CliCommand[] {
    return [...this.commands.values()];
  }

  resolve(tokens: readonly string[]): { command?: CliCommand; rest: readonly string[]; groupPrefix?: string } {
    if (tokens.length === 0) return { rest: [] };
    // Try two-word subcommand first (e.g. "flow graph", "pack list")
    if (tokens.length >= 2 && !tokens[0]!.startsWith("-") && !tokens[1]!.startsWith("-")) {
      const twoWord = `${tokens[0]} ${tokens[1]}`;
      const canonical = this.aliasMap.get(twoWord) ?? twoWord;
      const hit = this.commands.get(canonical);
      if (hit) return { command: hit, rest: tokens.slice(2) };
    }
    if (!tokens[0]!.startsWith("-")) {
      const oneWord = tokens[0]!;
      const canonical = this.aliasMap.get(oneWord) ?? oneWord;
      const hit = this.commands.get(canonical);
      if (hit) return { command: hit, rest: tokens.slice(1) };
      const prefix = `${oneWord} `;
      const hasGroup = [...this.commands.keys()].some((k) => k.startsWith(prefix));
      if (hasGroup) return { rest: tokens.slice(1), groupPrefix: oneWord };
    }
    return { rest: tokens };
  }

  formatRootHelp(): string {
    const cmds = this.list();
    const width = Math.max(...cmds.map((c) => c.name.length), 14);
    const lines: string[] = [
      `reflex ${this.version} — evidence-backed guardrails and verified workflows for coding agents`,
      "",
      "Usage:",
      "  reflex <command> [options]",
      "",
      "Commands:",
      ...cmds.map((c) => `  ${c.name.padEnd(width + 2)}${c.summary}`),
      "",
      "Global Options:",
      "  --json              Emit machine-readable JSON ({ ok, ... }) to stdout",
      "  -h, --help          Show help (root or per-command)",
      "  -V, --version       Print version",
      "",
      "Exit Codes:",
      "  0  Success",
      "  1  Validation, check, or runtime failure",
      "  2  CLI usage or argument error",
      "",
      "Examples:",
      "  reflex init --host auto --dry-run --json",
      "  reflex init --host auto --yes --json",
      "  reflex status --json",
      "  reflex check . --json",
      "  reflex trust . --yes --json",
      "  reflex report --project . --json",
    ];
    return `${lines.join("\n")}\n`;
  }

  formatGroupHelp(prefix: string): string {
    const sub = this.list().filter((c) => c.name.startsWith(`${prefix} `));
    const width = Math.max(...sub.map((c) => c.name.length), 16);
    return [
      `reflex ${prefix} — subcommands`,
      "",
      "Usage:",
      `  reflex ${prefix} <subcommand> [options]`,
      "",
      "Subcommands:",
      ...sub.map((c) => `  ${c.name.padEnd(width + 2)}${c.summary}`),
      "",
      `Run "reflex ${prefix} <subcommand> --help" for command options and examples.`,
      "",
    ].join("\n");
  }

  emitRootHelp(io: CliIO, json: boolean): void {
    if (json) {
      emitJson(io, {
        version: this.version,
        commands: this.list().map((c) => ({ name: c.name, summary: c.summary, usage: c.usage })),
      });
    } else {
      io.stdout(this.formatRootHelp());
    }
  }

  emitGroupHelp(io: CliIO, prefix: string, json: boolean): void {
    if (json) {
      emitJson(io, {
        group: prefix,
        subcommands: this.list()
          .filter((c) => c.name.startsWith(`${prefix} `))
          .map((c) => ({ name: c.name, summary: c.summary, usage: c.usage })),
      });
    } else {
      io.stdout(this.formatGroupHelp(prefix));
    }
  }

  emitCommandHelp(io: CliIO, cmd: CliCommand, json: boolean): void {
    if (json) {
      emitJson(io, {
        command: cmd.name,
        summary: cmd.summary,
        usage: cmd.usage,
        options: [...(cmd.options ?? []), ...GLOBAL_OPTIONS],
        examples: cmd.examples ?? [],
      });
    } else {
      io.stdout(formatCommandHelp(cmd));
    }
  }

  async run(argv: readonly string[], io: CliIO): Promise<number> {
    let start = 0;
    let leadingJson = false;
    while (start < argv.length && argv[start] === "--json") {
      leadingJson = true;
      start++;
    }
    const tokens = argv.slice(start);
    const jsonHint = leadingJson || argv.includes("--json");
    try {
      if (tokens.length === 0) {
        if (jsonHint) {
          emitJson(io, { version: this.version, commands: this.list().map((c) => c.name) });
          return 0;
        }
        io.stdout(this.formatRootHelp());
        return 0;
      }

      const first = tokens[0]!;
      if (first === "--version" || first === "-V" || first === "version") {
        if (jsonHint) {
          emitJson(io, { name: "reflex", version: this.version });
        } else {
          io.stdout(`${this.version}\n`);
        }
        return 0;
      }

      if (first === "--help" || first === "-h") {
        this.emitRootHelp(io, jsonHint);
        return 0;
      }

      if (first === "help") {
        const target = tokens.slice(1).filter((t) => t !== "--json");
        if (target.length === 0) {
          this.emitRootHelp(io, jsonHint);
          return 0;
        }
        const resolved = this.resolve(target);
        if (resolved.command) {
          this.emitCommandHelp(io, resolved.command, jsonHint);
          return 0;
        }
        if (resolved.groupPrefix) {
          this.emitGroupHelp(io, resolved.groupPrefix, jsonHint);
          return 0;
        }
        throw new CliError(2, {
          code: "UNKNOWN_COMMAND",
          message: `Unknown command "${target.join(" ")}"`,
          hint: 'Run "reflex --help" to list available commands.',
        });
      }

      const resolved = this.resolve(tokens);
      if (!resolved.command) {
        if (resolved.groupPrefix) {
          const rest = resolved.rest;
          const restNonJson = rest.filter((t) => t !== "--json");
          if (restNonJson.length === 0 || rest.includes("--help") || rest.includes("-h")) {
            this.emitGroupHelp(io, resolved.groupPrefix, jsonHint);
            return 0;
          }
          throw new CliError(2, {
            code: "UNKNOWN_SUBCOMMAND",
            message: `Unknown subcommand "${resolved.groupPrefix} ${restNonJson[0]}"`,
            hint: `Run "reflex ${resolved.groupPrefix} --help" to see subcommands.`,
          });
        }
        if (first.startsWith("-")) {
          throw new CliError(2, {
            code: "UNKNOWN_FLAG",
            message: `Unknown option "${first}"`,
            hint: 'Run "reflex --help" to see supported options.',
          });
        }
        throw new CliError(2, {
          code: "UNKNOWN_COMMAND",
          message: `Unknown command "${first}"`,
          hint: 'Run "reflex --help" to list available commands.',
        });
      }

      const cmdArgv = leadingJson ? ["--json", ...resolved.rest] : resolved.rest;
      const parsed = parseCommandArgs(cmdArgv, resolved.command.options ?? []);
      if (parsed.help) {
        this.emitCommandHelp(io, resolved.command, parsed.json);
        return 0;
      }

      const code = await resolved.command.run(parsed, io);
      return code ?? 0;
    } catch (err) {
      if (err instanceof CliError) {
        return emitError(io, jsonHint, err.exitCode, err.errors);
      }
      return emitError(io, jsonHint, 1, [
        {
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
      ]);
    }
  }
}
