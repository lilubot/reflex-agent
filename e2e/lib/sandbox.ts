import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { E2ELogKind, E2ELogRow, E2ESandboxInterface, WriteOptions } from "./types.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

export const SANDBOX_ENV_KEYS = [
  "REFLEX_HOME",
  "HOME",
  "USERPROFILE",
  "REFLEX_PAUSED",
  "CLAUDE_CONFIG_DIR",
  "OMP_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
  "CODEX_HOME",
  "REFLEX_HOST_VERSION",
  "REFLEX_KIND",
  "REFLEX_MODEL",
  "REFLEX_ENV",
] as const;

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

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

type TrustDoc = { hashes: Record<string, "allow" | "deny"> };

function readTrustStrict(home: string): TrustDoc {
  const file = join(home, "trust.json");
  if (!existsSync(file)) return { hashes: {} };
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object" || !("hashes" in raw) || typeof raw.hashes !== "object" || raw.hashes === null) {
    throw new Error("Invalid trust document; refusing to overwrite it");
  }
  const hashes: Record<string, "allow" | "deny"> = {};
  for (const [hash, value] of Object.entries(raw.hashes)) {
    if (value === "allow" || value === "deny") hashes[hash] = value;
  }
  return { hashes };
}

function atomicHomeWrite(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    const deadline = Date.now() + 500;
    for (;;) {
      try {
        renameSync(tmp, file);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? "";
        if (!["EPERM", "EACCES", "EBUSY"].includes(code) || Date.now() >= deadline) throw e;
        Atomics.wait(wait, 0, 0, 10);
      }
    }
  } finally {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

export function trustHashes(home: string, hashes: readonly string[]): void {
  mkdirSync(home, { recursive: true });
  const lock = join(home, "trust.lock");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM") throw e;
      if (Date.now() >= deadline) {
        throw new Error(`trust.lock held at ${lock}`);
      }
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  const file = join(home, "trust.json");
  try {
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    const trust = readTrustStrict(home);
    for (const hash of hashes) trust.hashes[hash] = "allow";
    atomicHomeWrite(file, `${JSON.stringify(trust, null, 2)}\n`);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export class E2ESandbox implements E2ESandboxInterface {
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
  readonly repoRoot = REPO_ROOT;
  private cleaned = false;

  constructor(prefix = "reflex-e2e-") {
    this.root = mkdtempSync(join(tmpdir(), prefix));
    this.home = join(this.root, "home");
    this.osHome = join(this.root, "osHome");
    this.claudeConfigDir = join(this.osHome, ".claude");
    this.ompAgentDir = join(this.osHome, ".omp", "agent");
    this.piAgentDir = join(this.osHome, ".pi", "agent");
    this.codexHome = join(this.osHome, ".codex");
    this.repo = join(this.root, "repo");
    this.out = join(this.root, "out");
    this.sessions = join(this.root, "sessions");
    mkdirSync(this.home, { recursive: true });
    mkdirSync(join(this.home, "packs"), { recursive: true });
    mkdirSync(this.osHome, { recursive: true });
    mkdirSync(this.claudeConfigDir, { recursive: true });
    mkdirSync(this.ompAgentDir, { recursive: true });
    mkdirSync(this.piAgentDir, { recursive: true });
    mkdirSync(this.codexHome, { recursive: true });
    mkdirSync(join(this.repo, ".reflex"), { recursive: true });
    mkdirSync(this.out, { recursive: true });
    mkdirSync(this.sessions, { recursive: true });
  }

  env(extra: Record<string, string | undefined> = {}): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) out[k] = v;
    }
    out.REFLEX_HOME = this.home;
    out.HOME = this.osHome;
    out.USERPROFILE = this.osHome;
    out.CLAUDE_CONFIG_DIR = this.claudeConfigDir;
    out.OMP_AGENT_DIR = this.ompAgentDir;
    out.PI_CODING_AGENT_DIR = this.piAgentDir;
    out.CODEX_HOME = this.codexHome;
    delete out.REFLEX_PAUSED;
    delete out.REFLEX_HOST_VERSION;
    delete out.REFLEX_KIND;
    delete out.REFLEX_MODEL;
    delete out.REFLEX_ENV;
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
    return out;
  }

  async withEnv<T>(fn: () => Promise<T> | T, extra: Record<string, string | undefined> = {}): Promise<T> {
    const keys = new Set<string>([...SANDBOX_ENV_KEYS, ...Object.keys(extra)]);
    const saved = new Map<string, string | undefined>();
    for (const key of keys) {
      saved.set(key, process.env[key]);
    }
    process.env.REFLEX_HOME = this.home;
    process.env.HOME = this.osHome;
    process.env.USERPROFILE = this.osHome;
    process.env.CLAUDE_CONFIG_DIR = this.claudeConfigDir;
    process.env.OMP_AGENT_DIR = this.ompAgentDir;
    process.env.PI_CODING_AGENT_DIR = this.piAgentDir;
    process.env.CODEX_HOME = this.codexHome;
    delete process.env.REFLEX_PAUSED;
    delete process.env.REFLEX_HOST_VERSION;
    delete process.env.REFLEX_KIND;
    delete process.env.REFLEX_MODEL;
    delete process.env.REFLEX_ENV;
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      return await fn();
    } finally {
      for (const [key, prev] of saved) {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
    }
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
    mkdirSync(this.home, { recursive: true });
    writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    return target;
  }

  trustProjectFiles(relPaths?: readonly string[]): string[] {
    const projectDir = join(this.repo, ".reflex");
    const targets = relPaths
      ? relPaths.map((p) => (isAbsolute(p) ? p : join(projectDir, p)))
      : walkFiles(projectDir).filter((f) => f.endsWith(".md"));
    const hashes = targets.map((f) => sha256(readFileSync(f)));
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

  readLogs(): E2ELogRow[] {
    const rows: E2ELogRow[] = [];
    for (const { raw } of this.readRawLogs()) {
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          rows.push(JSON.parse(trimmed) as E2ELogRow);
        } catch {
          // Ignore partial/malformed lines when inspecting logs
        }
      }
    }
    return rows;
  }

  readLogsOfKind<K extends E2ELogKind>(kind: K): (E2ELogRow & { kind: K })[] {
    return this.readLogs().filter((r): r is E2ELogRow & { kind: K } => r.kind === kind);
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
