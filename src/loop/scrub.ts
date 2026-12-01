import { homedir } from "node:os";
import type { LogRow } from "../types";

// Secret and home-path scrubbing before log writes and learned-rule writes (#81, conformance/scrub.jsonl).
const ENV_SECRET = /\b([A-Za-z_][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))=(?!\\?\[redacted\\?\])(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"';&|)`]+)/gi;
const BEARER_SECRET = /\bBearer\s+(?!\\?\[redacted\\?\])[A-Za-z0-9._~+/=-]{8,}/gi;
/** Credential token families as (prefix, value shape) pairs — ONE list, two screens: the
 * text scrubber below redacts a full token, and the command-delta screen (cmddelta.ts)
 * refuses a value on the family prefix alone (fail-closed: no length rules), so the two
 * can never diverge on what counts as a credential (#81, #87). */
const CREDENTIAL_FAMILIES: [prefix: string, value: string][] = [
 ["gh[pousr]_", "[A-Za-z0-9_#]{8,}"],
 ["github_pat_", "[A-Za-z0-9_#]{8,}"],
 ["sk-(?:ant-|proj-)?", "[A-Za-z0-9_#-]{8,}"],
 ["xox[bpas]-", "[A-Za-z0-9#-]{8,}"],
 ["AKIA", "[0-9A-Z#]{12,}"],
 ["eyJ[A-Za-z0-9_-]{5,}\\.eyJ[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,}", ""],
];
const TOKEN_SECRET = new RegExp(`\\b(?:${CREDENTIAL_FAMILIES.map(([p, v]) => p + v).join("|")})\\b`, "gi");
/** Prefix-only credential test for refusal screens: a value from any family is refused whole. */
export const CREDENTIAL_PREFIX = new RegExp(`^(?:${CREDENTIAL_FAMILIES.map(([p]) => p).join("|")})`, "i");
/** Exact credential flags: preserve benign names and valueless flags. Backslash and PowerShell
 * backtick escapes consume the next character — including whitespace, so quoted or escaped
 * secrets (`--token alpha`|bravo` next`) are removed whole. Inside a quoted value a backtick
 * also escapes the closing quote itself (`` `"``, so `--token "alpha`" bravo"` is ONE value; #180). */
const FLAG_NAMES = "api-key|auth-token|client-secret|db-password|password|access-token|token";
const FLAG_VALUE = String.raw`(?:"(?:\\[\s\S]|` + "`" + String.raw`[\s\S]|[^"\\` + "`" + String.raw`])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|` + "`" + String.raw`[\s\S]|[^\s"'\\])+`;
const FLAG_REDACTED = String.raw`\\?\[redacted\\?\]`;
// Group 1 is the (empty) left boundary: a credential flag counts anywhere it is not part of a longer word or flag, so a quote, `=` or `(`
// before it does not hide it (`tool "--password=…"`).
const FLAG_BOUNDARY = String.raw`((?<![\w-]))`;
const FLAG_EQUALS = new RegExp(String.raw`${FLAG_BOUNDARY}(--(?:${FLAG_NAMES}))=(?!${FLAG_REDACTED})${FLAG_VALUE}`, "gi");
const FLAG_SEPARATED = new RegExp(String.raw`${FLAG_BOUNDARY}(--(?:${FLAG_NAMES}))(\s+)(?!-)(?!${FLAG_REDACTED})${FLAG_VALUE}`, "gi");
const FLAG_REGEX_SEPARATED = new RegExp(String.raw`${FLAG_BOUNDARY}(--(?:${FLAG_NAMES}))(\\s[+*?]?)(?![+*?])(?!-)(?!${FLAG_REDACTED})${FLAG_VALUE}`, "gi");
// A whole quoted argument (`"--token x y"`): the value runs to the MATCHING quote. Without this the closing quote would open a new
// quoted segment in FLAG_VALUE and swallow the text after it while leaving the secret in place. Backslash and backtick escapes —
// including a backticked quote (`"--token alpha`" bravo"`) — keep the value whole to its matching quote.
const FLAG_QUOTED = new RegExp(String.raw`(["'])(--(?:${FLAG_NAMES}))(=|\s+(?!-))(?!${FLAG_REDACTED})(?:\\[\s\S]|` + "`" + String.raw`[\s\S]|(?!\1)[^\\` + "`" + String.raw`])+\1`, "gi");
const UNESCAPED_REDACTED = /(?<!\\)\[redacted\]/gi;
// `/` is escaped too: match lines spell POSIX home paths in regex-source form (`\/Users\/alice`).
const REGEX_META = /[.*+?^${}()|[\]\\/]/g;

function replaceHome(text: string, homeDir: string | undefined, escapeForRegex: boolean): string {
 const raw = (homeDir ?? homedir()).replace(/[\\/]+$/, "");
 if (raw.length < 2) return text;
 const posix = raw.replaceAll("\\", "/");
 const win = raw.replaceAll("/", "\\");
 const flags = /^[A-Za-z]:/.test(raw) ? "gi" : "g";
 const variants = [posix, win];
 if (escapeForRegex) {
  variants.unshift(posix.replace(REGEX_META, "\\$&"), win.replace(REGEX_META, "\\$&"));
 }
 let out = text;
 const seen: Record<string, true> = {};
 for (const v of variants) {
  if (!v || seen[v]) continue;
  seen[v] = true;
  const escaped = v.replace(REGEX_META, "\\$&");
  out = out.replace(new RegExp(`${escaped}(?=$|[\\\\/:"'\\s,;)\\]}])`, flags), "~");
 }
 return out;
}

/** Scrub well-known secret tokens, Bearer credentials, secret env assignments, credential
 * flag values, and the user's home path. */
export function scrub(text: string, homeDir?: string): string {
 const s = text
  .replace(FLAG_QUOTED, "$1$2$3[redacted]$1")
  .replace(FLAG_EQUALS, "$1$2=[redacted]")
  .replace(FLAG_SEPARATED, "$1$2$3[redacted]")
  .replace(ENV_SECRET, "$1=[redacted]")
  .replace(BEARER_SECRET, "Bearer [redacted]")
  .replace(TOKEN_SECRET, "[redacted]");
 return replaceHome(s, homeDir, false);
}

/**
 * Scrub a learned rule file before disk write. Inside frontmatter `match:` lines, `[redacted]` is
 * regex-escaped (`\[redacted\]`) so it never compiles as the character class `[redacted]`.
 */
export function scrubRule(content: string, homeDir?: string): string {
 const lines = content.split("\n");
 let inFrontmatter = false;
 let seenOpen = false;
 for (let i = 0; i < lines.length; i++) {
  const line = lines[i]!;
  const trimmed = line.replace(/\r$/, "");
  if (trimmed === "---") {
   if (!seenOpen) {
    seenOpen = true;
    inFrontmatter = true;
    continue;
   }
   if (inFrontmatter) {
    // Metadata keys are separate fields; only the body may carry values across lines.
    const header = lines.slice(0, i + 1).join("\n");
    return i + 1 === lines.length ? header : `${header}\n${scrub(lines.slice(i + 1).join("\n"), homeDir)}`;
   }
  }
  if (inFrontmatter && /^\s*match:\s*/.test(line)) {
   const cr = line.endsWith("\r") ? "\r" : "";
   const body = cr ? line.slice(0, -1) : line;
   const m = /^(\s*match:\s*)(.*)$/.exec(body)!;
   const cleaned = scrub(m[2]!, homeDir)
    .replace(FLAG_REGEX_SEPARATED, "$1$2$3\\[redacted\\]")
    .replace(UNESCAPED_REDACTED, "\\[redacted\\]");
   lines[i] = `${m[1]!}${replaceHome(cleaned, homeDir, true)}${cr}`;
  } else {
   lines[i] = scrub(line, homeDir);
  }
 }
 return seenOpen ? lines.join("\n") : scrub(content, homeDir);
}

/** Scrub every free-text field on a log row before field length caps are applied. */
export function scrubRow<T extends LogRow>(row: T, homeDir?: string): T {
 switch (row.kind) {
  case "prompt":
   return { ...row, text: scrub(row.text, homeDir), session: row.session === undefined ? undefined : scrub(row.session, homeDir) };
  case "tool":
   return {
    ...row,
    command: row.command === undefined ? undefined : scrub(row.command, homeDir),
    path: row.path === undefined ? undefined : scrub(row.path, homeDir),
    call: row.call === undefined ? undefined : scrub(row.call, homeDir),
    session: row.session === undefined ? undefined : scrub(row.session, homeDir),
   };
  case "result":
   return {
    ...row,
    text: scrub(row.text, homeDir),
    call: row.call === undefined ? undefined : scrub(row.call, homeDir),
    session: row.session === undefined ? undefined : scrub(row.session, homeDir),
   };
  case "fired":
   return {
    ...row,
    snippet: scrub(row.snippet, homeDir),
    call: row.call === undefined ? undefined : scrub(row.call, homeDir),
    session: row.session === undefined ? undefined : scrub(row.session, homeDir),
   };
  case "stop":
   return { ...row, text: scrub(row.text, homeDir), session: row.session === undefined ? undefined : scrub(row.session, homeDir) };
  case "end":
   return { ...row, session: scrub(row.session, homeDir) };
  case "verdict":
   return { ...row, reason: scrub(row.reason, homeDir), session: row.session === undefined ? undefined : scrub(row.session, homeDir) };
  case "flow":
   return {
    ...row,
    reason: row.reason === undefined ? undefined : scrub(row.reason, homeDir),
    call: row.call === undefined ? undefined : scrub(row.call, homeDir),
   };
  default:
   return row;
 }
}
