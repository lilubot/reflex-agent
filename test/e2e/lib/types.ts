export type FeatureTag = "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "CROSS";
export type TierNumber = 1 | 2 | 3 | 4;
export type E2EStatus = "PASS" | "FAIL" | "SKIP";

export interface E2EResult {
  id: string;
  tier: TierNumber;
  feature: FeatureTag;
  title: string;
  status: E2EStatus;
  durationMs: number;
  message?: string;
}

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

export interface E2ESandboxInterface {
  readonly root: string;
  readonly home: string;
  readonly repo: string;
  readonly out: string;
  readonly sessions: string;
  readonly repoRoot: string;
  writeFile(absOrRelToRoot: string, content: string, opts?: WriteOptions): string;
  writeProjectFile(relPath: string, content: string, opts?: WriteOptions): string;
  writeUserFile(relPath: string, content: string, opts?: WriteOptions): string;
  writePackFile(packName: string, relPath: string, content: string, opts?: WriteOptions): string;
  writeRepoFile(relPath: string, content: string, opts?: WriteOptions): string;
  writeConfig(config: Record<string, unknown>): string;
  trustProjectFiles(relPaths?: readonly string[]): string[];
  copyShippedPacks(packNames?: readonly string[]): string[];
  readLogs(): import("../../../src/types.ts").LogRow[];
  readLogsOfKind<K extends import("../../../src/types.ts").LogRow["kind"]>(
    kind: K,
  ): Extract<import("../../../src/types.ts").LogRow, { kind: K }>[];
  readRawLogs(): { file: string; raw: string }[];
  withEnv<T>(fn: () => Promise<T> | T): Promise<T>;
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
  feature: FeatureTag;
  title: string;
  run: (ctx: E2ERunContext) => Promise<void> | void;
}
