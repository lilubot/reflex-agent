// Error-signature extraction and folding (move-only split of learn.ts; behavior unchanged).
import { scrub } from "../scrub";

// A Python-style traceback buries the actual error in its last line; the header is shared
// by every traceback on earth, so keying on it collapses all tracebacks into one rule.
const TRACEBACK_HEADER = /^traceback \(most recent call last\):?$/i;
/** Wording that marks a line as describing the failure rather than announcing the tool. */
const ERRORISH = /error|fail|exception|cannot|can't|not found|no such|denied|invalid|refused|timed? ?out|missing|unexpected|^\s*not ok\b|never displayed|not fully displayed/i;
/** A runner's opening announcement: it names the tool, never the failure (#32). */
const RUNNER_BANNER = /^(?:bun test v\d|TAP version \d)/i;
/**
 * A whole aggregate count line (`Pytest: 3 passed, 1 failed in 2.10s`, `Tests: 1 failed, 4 total`,
 * rtk's `PASS (4) FAIL (3) skipped (2)`): it reports that something failed, not what (#32). Only
 * lines made of counts qualify, so an error that mentions a count (`expected 1 failed request`) is kept.
 */
const COUNT_SUMMARY =
 /^\W*(?:[\w .-]+:\s*)?(?:(?:\d+\s+(?:passed|failed|failing|passing|pass|fail|skipped|skip|pending|todo|errors?|tests?|total)\b|(?:pass|fail|skipped|skip)\s*\(\d+\))[,;\s]*)+(?:in\s+[\d.]+\s*m?s)?\W*$/i;
/** The host's rendering of a command that printed nothing; with an exit-code line it is all a silent nonzero exit leaves (#31). */
const SILENT_EXIT = /^(?:\(no output\)|command exited with code \d+)$/i;
/**
 * Lines the host or an output wrapper appends after a command's own output (#50): exit status,
 * wall time, rtk's pointer to the full log. Status, never the failure.
 */
const HOST_TRAILER = /^\s*(?:command exited with code \d+|wall time: [\d.]+ ?s(?:econds)?|\[full output: [^\]]*\])\s*$/i;
/**
 * git prints fetch/merge progress to stderr even on success (issue #35): a `From <remote>`
 * opener or a marker-led ref-update line (` * branch main -> FETCH_HEAD`, `+ <sha> b -> o/b
 * (forced update)`) is never the failure signature. When such chatter is present, only git's
 * own `error:`/`fatal:` diagnostic is; with none, the text has no admissible signature.
 */
const GIT_FROM_REMOTE = /^from\s+\S+$/i;
const GIT_REF_UPDATE = /^\s*[*!=+-]\s+\S.*->\s*\S/;
const GIT_CHATTER = (l: string): boolean => GIT_FROM_REMOTE.test(l) || GIT_REF_UPDATE.test(l);
const GIT_DIAGNOSTIC = /^\s*(?:error|fatal):\s/i;
// Names the regex-metachar formula; inlining the char class would explain nothing.
export const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Failure-evidence admission. Issue #8: aggregate non-zero status with blank or bare-count
 * stdout ("", "  ", "0") is not evidence — keying on it would mint a match-everything `^`
 * anchor. #31: neither is a silent nonzero exit (the host's "(no output)" placeholder plus
 * its exit-code line). #32: nor a runner banner or count summary whose failure line fell
 * outside the captured text. Anything else the host flagged as an error stays admissible;
 * nothing beyond the host's own error flag is ever inferred (no invented pipeline exit codes).
 */
export const failureEvidence = (text: string): boolean => {
 const t = text.trim();
 if (t === "" || /^\d+$/.test(t)) return false;
 // #31: "(no output)" plus "Command exited with code 1" is a silent nonzero exit (a search with no match), not an error
 if (t.split(/\r?\n/).every((l) => l.trim() === "" || SILENT_EXIT.test(l.trim()) || HOST_TRAILER.test(l))) return false;
 // #32: a banner or count summary with no failure line inside the captured text names no error;
 // #35: nor does git chatter with no error:/fatal: line
 const s = signatureLine(t);
 return s !== undefined && s.line !== "";
};

/**
 * A line that STARTS with an error class (`Error: …`, `TypeError: …`). After a bare `file:line`
 * first line (Node's uncaught-exception layout) it beats a line that merely contains error
 * wording: Node echoes the failing source line (often `throw new Error("…")`) before the
 * thrown `Error: …` line. Elsewhere (runner banners) it is not preferred: a captured log line
 * starting `Error:` would displace the runner's own failure line.
 */
const ERROR_HEAD = /^\s*(?:[a-z_$][\w$.]*(?:error|exception)|error|fatal|panic)(?:\[[^\]]*\])?:\s/i;

/**
 * The line a signature is keyed on: for a Python-style traceback the final exception line
 * (the specific error); after a bare `file:line` location, the first later line that starts
 * with an error class; when the first line is a banner with no error wording (`bun test v…`,
 * `TAP version 13`) the first line that has some; else the first line. Aggregate count lines
 * (`3 passed, 1 failed`) are never chosen, and a runner banner with no error line after it
 * yields "" (#32). `anchored` is false when the chosen line is not the text's opening line,
 * so the derived pattern matches mid-text.
 * git chatter never keys a signature (issue #35): within such output only git's own
 * `error:`/`fatal:` diagnostic qualifies — unanchored, since it follows the chatter; with
 * none there is no admissible line, so no candidate is ever minted from that text.
 */
function signatureLine(text: string): { line: string; anchored: boolean } | undefined {
 const raw = text.split(/\r?\n/).filter((l) => l.trim() !== "");
 if (raw.some(GIT_CHATTER)) {
  const diagnostic = raw.find((l) => GIT_DIAGNOSTIC.test(l));
  return diagnostic === undefined ? undefined : { line: diagnostic.trim(), anchored: false };
 }
 const lines = raw.filter((l) => !COUNT_SUMMARY.test(l) && !HOST_TRAILER.test(l));
 if (lines.length > 1 && TRACEBACK_HEADER.test(lines[0]!)) {
  return { line: lines[lines.length - 1]!, anchored: false };
 }
 const location = /^\S+:\d+\s*$/.test(lines[0] ?? "");
 if (lines.length > 1 && (location || !ERRORISH.test(lines[0]!))) {
  const telling = (location ? lines.slice(1).find((l) => ERROR_HEAD.test(l)) : undefined) ?? lines.find((l) => ERRORISH.test(l));
  if (telling && telling !== lines[0]) return { line: telling.trim(), anchored: false };
 }
 if (RUNNER_BANNER.test(lines[0] ?? "")) return { line: "", anchored: true };
 return { line: lines[0] ?? "", anchored: lines[0] === raw[0] };
}

/** Grouping key: signature line, variable slots folded, digits → #, lowercased, capped at 120 chars. */
export function errorSignature(text: string): string | undefined {
 const s = signatureLine(scrub(text));
 if (s === undefined) return undefined; // git chatter with no error:/fatal: line: no signature
 return foldSignature(s.line).sig;
}

/**
 * Match source for the same line: the signature generalized back into a regex, so the
 * learned reflex fires on the RAW errors it was mined from (digit runs → \d+, an extension
 * path or basename → any file, a hashline tag → any tag, an anchor line list → any list, a
 * redaction marker → \S+). Signature and pattern must stay in step.
 */
export function errorPattern(text: string): string | undefined {
 const s = signatureLine(scrub(text));
 if (s === undefined) return undefined;
 return `${s.anchored ? "^" : ""}${foldSignature(s.line).source}`;
}

// ponytail: right boundary via one lookahead — the fold (isFileBase) rejects longer extensions, so must the slot
const FILE_RE = "\\S*\\.[A-Za-z][A-Za-z0-9]{0,3}(?::\\d+)*:?(?![A-Za-z0-9])";
const TAG_RE = "\\[[^\\]]*#[0-9A-Fa-f]{4}\\]|#[0-9A-Fa-f]{4}";
const LINES_RE = "\\d+(?:[\\s,.-]+\\d+)*";

/** A basename with a 1–4 char extension, ignoring a trailing `:line` suffix. Skips `e.g` and `ready.timeout`. */
function isFileBase(base: string): boolean {
 const bare = base.replace(/(?::\d+)+:?$/g, "");
 const dot = bare.lastIndexOf(".");
 if (dot <= 0) return false;
 const ext = bare.slice(dot + 1);
 if (!/^[A-Za-z][A-Za-z0-9]{0,3}$/.test(ext)) return false;
 return bare.slice(0, dot).length >= 2 || ext.length >= 2;
}
/** Real file extensions a bare dotted token (no path separator) folds on without a `:line` suffix; `x.map`, `foo.bar` stay literal. */
const FILE_EXTS: Record<string, true> = { c: true, cpp: true, cs: true, css: true, go: true, h: true, html: true, java: true, js: true, cjs: true, json: true, jsx: true, md: true, mjs: true, py: true, rb: true, rs: true, sh: true, toml: true, ts: true, tsx: true, txt: true, xml: true, yml: true, yaml: true };

/** A bare dotted token folds only with a `:line` suffix or a real-file extension; path tokens are not gated (first pass). */
function foldsBareToken(token: string): boolean {
 const bare = token.replace(/(?::\d+)+$/, "");
 return bare !== token || FILE_EXTS[bare.slice(bare.lastIndexOf(".") + 1).toLowerCase()] === true;
}

/**
 * Slots that split one error class: extension paths/basenames, hashline tags (`[p#3F2A]`,
 * `#3F2A`), and the line list in `anchors to lines … of`. The parenthetical after
 * A bare dotted token (no path separator) folds only when it carries a `:line` suffix or its extension is a known
 * file extension. The 120-char cap may cut a literal part to an escaped prefix (`[redacted]` → `\S+`), but a slot it
 * cuts keeps its whole slot regex.
 * ponytail: one pass of sentinels, not a tokenizer.
 */
function foldSignature(line: string): { sig: string; source: string } {
 const gen = line
  .replace(/(never displayed)\s*\(.*$/i, "$1")
  .replace(/\[[^\[\]]*#[0-9A-Fa-f]{4}\]/g, "\u0002")
  .replace(/#[0-9A-Fa-f]{4}\b/g, "\u0002")
  .replace(/\blines\s+\d[\d\s,.-]*?(?=\s+of\b)/gi, "lines \u0003")
  .replace(/\S*[\\/]\S*/g, (token) => {
   const base = token.slice(Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\")) + 1);
   return isFileBase(base) ? "\u0001" : `\u0004${base}\u0004`;
  })
  .replace(/\u0004[^\u0004]*\u0004|\b[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,3}(?::\d+)*\b/g, (m) => (m.startsWith("\u0004") || !isFileBase(m) || !foldsBareToken(m) ? m : "\u0001"));
 let used = 0;
 let source = "";
 const literalSource = (shown: string): string => escapeRegex(shown).replace(/\d+/g, "\\d+").replace(/\\\[redacted\\\]/g, "\\S+");
 const slot = (re: string): string => `(?:${re})`;
 const take = (shown: string, pattern: string, slot = false): void => {
  if (used >= 120) return;
  const room = 120 - used;
  if (shown.length <= room) {
   used += shown.length;
   source += pattern;
  } else if (slot) {
   used = 120; // the cap may cut a slot's display word, never the slot itself
   source += pattern;
  } else {
   source += literalSource(shown.slice(0, room));
   used = 120;
  }
 };
 for (const part of gen.split(/(\u0001|\u0002|\u0003|\u0004[^\u0004]*\u0004)/)) {
  if (!part || used >= 120) continue;
  if (part === "\u0001") take("file", slot(FILE_RE), true);
  else if (part === "\u0002") take("tag", slot(TAG_RE), true);
  else if (part === "\u0003") take("#", slot(LINES_RE), true);
  else if (part.startsWith("\u0004")) take(part.slice(1, -1), `\\S*${escapeRegex(part.slice(1, -1)).replace(/\d+/g, "\\d+")}`, true);
  else take(part, literalSource(part));
 }
 const sig = gen
  .replace(/\u0004([^\u0004]*)\u0004/g, "$1")
  .replaceAll("\u0001", "file")
  .replaceAll("\u0002", "tag")
  .replaceAll("\u0003", "#")
  .replace(/\d/g, "#")
  .toLowerCase()
  .slice(0, 120);
 return { sig, source };
}
