export type TierNumber = 1 | 2 | 3 | 4 | 5;
export type AreaNumber = 1 | 2 | 3 | 4 | 5 | 6;

export type FeatureId =
  | "F-CORE-RULES"
  | "F-CORE-FLOWS"
  | "F-HOST-PROVIDER"
  | "F-LOG-ROTATION"
  | "F-GRAMMAR-UNLESS-CMD"
  | "F-GRAMMAR-GLOB-MCP-REDOS"
  | "F-KINDS-PROFILES"
  | "F-PARAM-PACKS"
  | "F-HOST-CC"
  | "F-HOST-OMP"
  | "F-HOST-PI"
  | "F-HOST-CODEX"
  | "F-CLI-CORE"
  | "F-CLI-WEDGE-PACKS";

export type WaveStatus = "shipped" | "v0.2-target";
export type E2EStatus = "PASS" | "FAIL" | "SKIP";

export const ALL_FEATURES: readonly FeatureId[] = [
  "F-CORE-RULES",
  "F-CORE-FLOWS",
  "F-HOST-PROVIDER",
  "F-LOG-ROTATION",
  "F-GRAMMAR-UNLESS-CMD",
  "F-GRAMMAR-GLOB-MCP-REDOS",
  "F-KINDS-PROFILES",
  "F-PARAM-PACKS",
  "F-HOST-CC",
  "F-HOST-OMP",
  "F-HOST-PI",
  "F-HOST-CODEX",
  "F-CLI-CORE",
  "F-CLI-WEDGE-PACKS",
] as const;

export class SkipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkipError";
  }
}

export interface WriteOptions {
  crlf?: boolean;
  trust?: boolean;
}

export type E2ELogKind =
  | "session"
  | "prompt"
  | "tool"
  | "result"
  | "fired"
  | "stop"
  | "end"
  | "override"
  | "verdict"
  | "flow";

export interface E2ELogRow {
  ts: string | number;
  kind: E2ELogKind | (string & {});
  [key: string]: unknown;
}

export interface ProcessResult {
  status: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface E2ESandboxInterface {
  readonly root: string;
  readonly home: string;
  readonly osHome: string;
  readonly claudeConfigDir: string;
  readonly ompAgentDir: string;
  readonly piAgentDir: string;
  readonly codexHome: string;
  readonly repo: string;
  readonly out: string;
  readonly sessions: string;
  readonly repoRoot: string;
  env(extra?: Record<string, string | undefined>): Record<string, string>;
  withEnv<T>(fn: () => Promise<T> | T, extra?: Record<string, string | undefined>): Promise<T>;
  writeFile(absOrRelToRoot: string, content: string, opts?: WriteOptions): string;
  writeProjectFile(relPath: string, content: string, opts?: WriteOptions): string;
  writeUserFile(relPath: string, content: string, opts?: WriteOptions): string;
  writePackFile(packName: string, relPath: string, content: string, opts?: WriteOptions): string;
  writeRepoFile(relPath: string, content: string, opts?: WriteOptions): string;
  writeConfig(config: Record<string, unknown>): string;
  trustProjectFiles(relPaths?: readonly string[]): string[];
  copyShippedPacks(packNames?: readonly string[]): string[];
  readRawLogs(): { file: string; raw: string }[];
  readLogs(): E2ELogRow[];
  readLogsOfKind<K extends E2ELogKind>(kind: K): (E2ELogRow & { kind: K })[];
  cleanup(): void;
}

export interface E2ERunContext {
  readonly live: boolean;
  readonly repoRoot: string;
  createSandbox(prefix?: string): E2ESandboxInterface;
  withSandbox<T>(fn: (sb: E2ESandboxInterface) => Promise<T> | T, prefix?: string): Promise<T>;
}

export interface E2ECase {
  id: string;
  tier: TierNumber;
  area: AreaNumber;
  features: FeatureId[];
  wave: WaveStatus;
  name: string;
  liveOnly?: boolean;
  timeoutMs?: number;
  run: (ctx: E2ERunContext) => Promise<void> | void;
}

export interface E2EResult {
  id: string;
  tier: TierNumber;
  area: AreaNumber;
  features: FeatureId[];
  wave: WaveStatus;
  name: string;
  status: E2EStatus;
  durationMs: number;
  message?: string;
}
