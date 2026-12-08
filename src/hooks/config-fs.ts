// Zero-dependency safe config and file-system helpers shared across host installers and CLI.
// Uses Node builtins only, node:path everywhere, CRLF/BOM-preserving formatting, and symlink-refusal checks.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export type ConfigFsErrorCode =
  | "SYMLINK_REFUSED"
  | "READ_ERROR"
  | "WRITE_ERROR"
  | "MALFORMED_JSON"
  | "INVALID_ROOT";

export class ConfigFsError extends Error {
  readonly code: ConfigFsErrorCode;
  readonly path: string;

  constructor(code: ConfigFsErrorCode, path: string, message: string) {
    super(message);
    this.name = "ConfigFsError";
    this.code = code;
    this.path = path;
  }
}

export interface TextFormat {
  hasBom: boolean;
  eol: "\n" | "\r\n";
  indent: string | number;
  trailingNewline: boolean;
}

export const DEFAULT_TEXT_FORMAT: TextFormat = {
  hasBom: false,
  eol: "\n",
  indent: 2,
  trailingNewline: true,
};

export function detectTextFormat(raw: string): { body: string; fmt: TextFormat } {
  const hasBom = raw.startsWith("\uFEFF");
  const body = hasBom ? raw.slice(1) : raw;
  const eol: "\n" | "\r\n" = body.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = body.endsWith("\n");
  const indentMatch = body.match(/(?:\r?\n)([ \t]+)\S/);
  const indent: string | number = indentMatch ? indentMatch[1]! : 2;
  return {
    body,
    fmt: { hasBom, eol, indent, trailingNewline },
  };
}

export function serializeJsonWithFormat(doc: Record<string, unknown>, fmt: TextFormat = DEFAULT_TEXT_FORMAT): string {
  let json = JSON.stringify(doc, null, fmt.indent);
  if (fmt.eol === "\r\n") json = json.replace(/\n/g, "\r\n");
  if (fmt.trailingNewline) json += fmt.eol;
  if (fmt.hasBom) json = `\uFEFF${json}`;
  return json;
}

export function assertSafeDir(dirPath: string): void {
  let st;
  try {
    st = lstatSync(dirPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new ConfigFsError(
      "READ_ERROR",
      dirPath,
      `Failed to inspect directory ${dirPath}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ConfigFsError(
      "SYMLINK_REFUSED",
      dirPath,
      st.isSymbolicLink()
        ? `Refusing symlinked directory: ${dirPath}`
        : `Expected directory (found non-directory): ${dirPath}`,
    );
  }
}

export function assertSafeFile(filePath: string): void {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new ConfigFsError(
      "READ_ERROR",
      filePath,
      `Failed to inspect file ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ConfigFsError(
      "SYMLINK_REFUSED",
      filePath,
      st.isSymbolicLink()
        ? `Refusing symlinked file: ${filePath}`
        : `Expected regular file (found non-regular file): ${filePath}`,
    );
  }
}

export function checkNotSymlink(
  filePath: string,
): { code: "SYMLINK_REFUSED" | "READ_ERROR"; error: string } | undefined {
  const parent = dirname(filePath);
  try {
    const dirSt = lstatSync(parent);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return {
        code: "SYMLINK_REFUSED",
        error: dirSt.isSymbolicLink()
          ? `Refusing symlinked directory: ${parent}`
          : `Expected directory at ${parent}`,
      };
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        code: "READ_ERROR",
        error: `Failed to inspect ${parent}: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        code: "SYMLINK_REFUSED",
        error: st.isSymbolicLink()
          ? `Refusing symlinked file: ${filePath}`
          : `Expected regular file at ${filePath}`,
      };
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return {
      code: "READ_ERROR",
      error: `Failed to inspect ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  return undefined;
}

function toDate(now?: () => Date | number): Date {
  if (!now) return new Date();
  const v = now();
  return v instanceof Date ? v : new Date(v);
}

export function writeRawBackup(
  targetPath: string,
  rawBytes: Buffer,
  mode = 0o600,
  now?: () => Date | number,
): string {
  const safeTs = toDate(now).toISOString().replace(/[:.]/g, "-");
  const base = `${targetPath}.bak-${safeTs}`;
  for (let attempt = 0; ; attempt++) {
    const candidate = attempt === 0 ? base : `${base}-${attempt}`;
    try {
      writeFileSync(candidate, rawBytes, { flag: "wx", mode });
      return candidate;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw e;
    }
  }
}

export function atomicWriteBytes(file: string, content: Buffer, mode = 0o600): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  try {
    writeFileSync(tmp, content, { mode });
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
      // best-effort cleanup
    }
  }
}

function splitDiffLines(text: string): string[] {
  if (text === "") return [];
  const out: string[] = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) {
      if (start < text.length) out.push(text.slice(start));
      break;
    }
    out.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  return out;
}

interface DiffOp {
  type: " " | "-" | "+";
  line: string;
  noNewline: boolean;
  oldLine?: number;
  newLine?: number;
}

function makeDiffOp(type: " " | "-" | "+", token: string, oldLine?: number, newLine?: number): DiffOp {
  const hasNewline = token.endsWith("\n");
  return {
    type,
    line: hasNewline ? token.slice(0, -1) : token,
    noNewline: !hasNewline,
    ...(oldLine !== undefined ? { oldLine } : {}),
    ...(newLine !== undefined ? { newLine } : {}),
  };
}

export function formatUnifiedDiff(before: string, after: string, pathLabel: string): string {
  const beforeNorm = before.replaceAll("\r\n", "\n");
  const afterNorm = after.replaceAll("\r\n", "\n");
  if (beforeNorm === afterNorm) return "";

  const oldLines = splitDiffLines(beforeNorm);
  const newLines = splitDiffLines(afterNorm);
  const m = oldLines.length;
  const n = newLines.length;
  const beforeLabel = beforeNorm === "" ? "/dev/null" : pathLabel;

  const ops: DiffOp[] = [];
  if (m * n > 2_000_000) {
    let prefix = 0;
    while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) {
      ops.push(makeDiffOp(" ", oldLines[prefix]!, prefix + 1, prefix + 1));
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < m - prefix &&
      suffix < n - prefix &&
      oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]
    ) {
      suffix++;
    }
    for (let i = prefix; i < m - suffix; i++) ops.push(makeDiffOp("-", oldLines[i]!, i + 1));
    for (let j = prefix; j < n - suffix; j++) ops.push(makeDiffOp("+", newLines[j]!, undefined, j + 1));
    for (let k = 0; k < suffix; k++) {
      const oi = m - suffix + k;
      const ni = n - suffix + k;
      ops.push(makeDiffOp(" ", oldLines[oi]!, oi + 1, ni + 1));
    }
  } else {
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (oldLines[i] === newLines[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * cols + j]!;
          const right = dp[i * cols + (j + 1)]!;
          dp[i * cols + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && oldLines[i] === newLines[j]) {
        ops.push(makeDiffOp(" ", oldLines[i]!, i + 1, j + 1));
        i++;
        j++;
      } else if (i < m && (j === n || dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!)) {
        ops.push(makeDiffOp("-", oldLines[i]!, i + 1));
        i++;
      } else {
        ops.push(makeDiffOp("+", newLines[j]!, undefined, j + 1));
        j++;
      }
    }
  }

  const CONTEXT = 3;
  const changeIndices: number[] = [];
  for (let k = 0; k < ops.length; k++) {
    if (ops[k]!.type !== " ") changeIndices.push(k);
  }
  if (changeIndices.length === 0) return "";

  const hunks: Array<[number, number]> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - CONTEXT);
    const end = Math.min(ops.length - 1, idx + CONTEXT);
    const prev = hunks.at(-1);
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      hunks.push([start, end]);
    }
  }

  const out: string[] = [`--- ${beforeLabel}`, `+++ ${pathLabel}`];
  for (const [start, end] of hunks) {
    let oldCount = 0;
    let newCount = 0;
    let firstOld: number | undefined;
    let firstNew: number | undefined;
    for (let k = start; k <= end; k++) {
      const op = ops[k]!;
      if (op.type !== "+") {
        oldCount++;
        if (firstOld === undefined) firstOld = op.oldLine;
      }
      if (op.type !== "-") {
        newCount++;
        if (firstNew === undefined) firstNew = op.newLine;
      }
    }
    let oldBefore = 0;
    let newBefore = 0;
    for (let k = 0; k < start; k++) {
      if (ops[k]!.type !== "+") oldBefore++;
      if (ops[k]!.type !== "-") newBefore++;
    }
    const oldStart = oldCount === 0 ? oldBefore : (firstOld ?? 1);
    const newStart = newCount === 0 ? newBefore : (firstNew ?? 1);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let k = start; k <= end; k++) {
      const op = ops[k]!;
      out.push(`${op.type}${op.line}`);
      if (op.noNewline) out.push("\\ No newline at end of file");
    }
  }

  return `${out.join("\n")}\n`;
}

export function filesDiffer(srcPath: string, destPath: string): boolean {
  if (!existsSync(destPath)) return true;
  try {
    return !readFileSync(srcPath).equals(readFileSync(destPath));
  } catch {
    return true;
  }
}
