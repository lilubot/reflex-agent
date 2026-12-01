import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { sha256 } from "../../../src/core/index.ts";
import { trustHashes } from "../../../src/loop/trust.ts";
import type { LogRow } from "../../../src/types.ts";
import type { E2ESandboxInterface, WriteOptions } from "./types.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");

function toLineEndings(content: string, crlf?: boolean): string {
  const normalized = content.replace(/\r\n/g, "\n");
  return crlf ? normalized.replace(/\n/g, "\r\n") : normalized;
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

export class E2ESandbox implements E2ESandboxInterface {
  readonly root: string;
  readonly home: string;
  readonly repo: string;
  readonly out: string;
  readonly sessions: string;
  readonly repoRoot = REPO_ROOT;
  private cleaned = false;

  constructor(prefix = "reflex-e2e-") {
    this.root = mkdtempSync(join(tmpdir(), prefix));
    this.home = join(this.root, "home");
    this.repo = join(this.root, "repo");
    this.out = join(this.root, "out");
    this.sessions = join(this.root, "sessions");
    mkdirSync(this.home, { recursive: true });
    mkdirSync(join(this.home, "packs"), { recursive: true });
    mkdirSync(join(this.repo, ".reflex"), { recursive: true });
    mkdirSync(this.out, { recursive: true });
    mkdirSync(this.sessions, { recursive: true });
  }

  writeFile(absOrRelToRoot: string, content: string, opts: WriteOptions = {}): string {
    const target = isAbsolute(absOrRelToRoot) ? absOrRelToRoot : join(this.root, absOrRelToRoot);
    mkdirSync(dirname(target), { recursive: true });
    const finalContent = toLineEndings(content, opts.crlf);
    writeFileSync(target, finalContent, "utf8");
    return target;
  }

  writeProjectFile(relPath: string, content: string, opts: WriteOptions = {}): string {
    const target = join(this.repo, ".reflex", relPath);
    const finalContent = toLineEndings(content, opts.crlf);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, finalContent, "utf8");
    if (opts.trust !== false) {
      trustHashes(this.home, [sha256(finalContent)]);
    }
    return target;
  }

  writeUserFile(relPath: string, content: string, opts: WriteOptions = {}): string {
    const target = join(this.home, relPath);
    return this.writeFile(target, content, opts);
  }

  writePackFile(packName: string, relPath: string, content: string, opts: WriteOptions = {}): string {
    const target = join(this.home, "packs", packName, relPath);
    return this.writeFile(target, content, opts);
  }

  writeRepoFile(relPath: string, content: string, opts: WriteOptions = {}): string {
    const target = join(this.repo, relPath);
    return this.writeFile(target, content, opts);
  }

  writeConfig(config: Record<string, unknown>): string {
    const target = join(this.home, "config.json");
    writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    return target;
  }

  trustProjectFiles(relPaths?: readonly string[]): string[] {
    const projectDir = join(this.repo, ".reflex");
    const targets = relPaths
      ? relPaths.map((p) => (isAbsolute(p) ? p : join(projectDir, p)))
      : walkFiles(projectDir).filter((f) => f.endsWith(".md"));
    const hashes = targets.map((f) => sha256(readFileSync(f, "utf8")));
    if (hashes.length > 0) trustHashes(this.home, hashes);
    return hashes;
  }

  copyShippedPacks(packNames?: readonly string[]): string[] {
    const packsRoot = join(this.repoRoot, "packs");
    if (!existsSync(packsRoot)) return [];
    const names = packNames
      ? [...packNames]
      : readdirSync(packsRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort();
    const copied: string[] = [];
    for (const name of names) {
      const src = join(packsRoot, name);
      if (!existsSync(src)) continue;
      const dest = join(this.home, "packs", name);
      cpSync(src, dest, { recursive: true });
      copied.push(dest);
    }
    return copied;
  }

  readRawLogs(): { file: string; raw: string }[] {
    const logDir = join(this.home, "log");
    if (!existsSync(logDir)) return [];
    return readdirSync(logDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .map((f) => ({
        file: join(logDir, f),
        raw: readFileSync(join(logDir, f), "utf8"),
      }));
  }

  readLogs(): LogRow[] {
    const rows: LogRow[] = [];
    for (const { raw } of this.readRawLogs()) {
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          rows.push(JSON.parse(trimmed) as LogRow);
        } catch {
          // Ignore partial/malformed lines when inspecting logs
        }
      }
    }
    return rows;
  }

  readLogsOfKind<K extends LogRow["kind"]>(kind: K): Extract<LogRow, { kind: K }>[] {
    return this.readLogs().filter((r): r is Extract<LogRow, { kind: K }> => r.kind === kind);
  }

  async withEnv<T>(fn: () => Promise<T> | T): Promise<T> {
    const prevReflexHome = process.env.REFLEX_HOME;
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevPaused = process.env.REFLEX_PAUSED;
    process.env.REFLEX_HOME = this.home;
    process.env.HOME = this.home;
    process.env.USERPROFILE = this.home;
    delete process.env.REFLEX_PAUSED;
    try {
      return await fn();
    } finally {
      if (prevReflexHome === undefined) delete process.env.REFLEX_HOME;
      else process.env.REFLEX_HOME = prevReflexHome;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevPaused === undefined) delete process.env.REFLEX_PAUSED;
      else process.env.REFLEX_PAUSED = prevPaused;
    }
  }

  cleanup(): void {
    if (this.cleaned) return;
    this.cleaned = true;
    rmSync(this.root, { recursive: true, force: true });
  }
}

export function createSandbox(prefix = "reflex-e2e-"): E2ESandbox {
  return new E2ESandbox(prefix);
}

export async function withSandbox<T>(
  fn: (sb: E2ESandbox) => Promise<T> | T,
  prefix = "reflex-e2e-",
): Promise<T> {
  const sb = createSandbox(prefix);
  try {
    return await sb.withEnv(() => fn(sb));
  } finally {
    sb.cleanup();
  }
}
