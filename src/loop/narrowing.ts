/**
 * Issue #42 companions to the #36 narrowed-rerun rule, applied to BOTH the rerun and
 * the failing command before their cores are compared: output-only flags and ONE
 * trailing read-only filter pipe change what a rerun PRINTS, never which tests run
 * or how they behave. Closed allowlists: anything not listed — unknown flags,
 * behavior-changing flags, redirects, substitutions, other pipe programs, several
 * pipes — is left untouched, and commandCore's existing refusal keeps the command
 * an eligible remedy (uncertain syntax must not prove a narrowed rerun).
 */

/** Boolean flags whose only effect is how much of the run is printed. */
const OUTPUT_FLAGS: Record<string, true> = { "-q": true, "-qq": true, "--quiet": true, "--no-header": true, "--no-summary": true };
/** `--tb` traceback styles (pytest): output detail only, never which tests run. */
const TB_STYLES: Record<string, true> = { auto: true, long: true, short: true, line: true, no: true, native: true };
/** `--color=` values (pytest): rendering only. */
const COLORS: Record<string, true> = { yes: true, no: true, auto: true };

/**
 * Drops output-only flags from a core token list (`--tb line` consumes its value).
 * A valued flag whose value is outside its closed set is kept, so it fails the #36
 * selection rules and the command stays an eligible remedy.
 */
export function stripOutputFlags(core: string[]): string[] {
 const out: string[] = [];
 for (let i = 0; i < core.length; i++) {
  const t = core[i]!;
  if (OUTPUT_FLAGS[t]) continue;
  const eq = t.indexOf("=");
  const flag = eq < 0 ? t : t.slice(0, eq);
  const val = (eq < 0 ? core[i + 1] ?? "" : t.slice(eq + 1)).toLowerCase();
  if (flag === "--tb" && TB_STYLES[val]) {
   i += eq < 0 ? 1 : 0;
   continue;
  }
  if (flag === "--color" && eq >= 0 && COLORS[val]) continue;
  out.push(t);
 }
 return out;
}

/** Read-only viewers a single trailing pipe may end in: they transform printed text only. */
const FILTER_READ: Record<string, true> = { tail: true, head: true, cat: true, grep: true };
/** Characters a filter argument may use outside quotes: no separator, redirect, or expansion. */
const FILTER_ARG = /^[\w./:=+*?%@-]$/;

/**
 * Strips ONE trailing read-only output filter (`… | tail -30`, `… 2>&1 | grep FAIL`),
 * including the unquoted `2>&1` feeding the pipe. Anything else — several pipes,
 * another program, a redirect or substitution in the filter, unbalanced quotes —
 * returns the input unchanged, so commandCore refuses it (`[]`) exactly as before.
 */
export function withoutTrailingFilter(cmd: string): string {
 let quote = "";
 let pipe = -1;
 let merge = -1;
 for (let i = 0; i < cmd.length; i++) {
  const c = cmd[i]!;
  if (quote) {
   if (c === quote) quote = "";
  } else if (c === '"' || c === "'") quote = c;
  else if (c === "|") {
   if (pipe >= 0) return cmd; // a pipeline is not one read-only filter
   pipe = i;
  } else if (c === "2" && (i === 0 || /\s/.test(cmd[i - 1]!)) && /^2>&1(?=\s*\|)/.test(cmd.slice(i))) merge = i;
 }
 if (pipe < 0 || quote) return cmd;
 const filter = cmd.slice(pipe + 1);
 const args: string[] = [];
 let fq = "";
 let arg = "";
 let started = false;
 for (let i = 0; i <= filter.length; i++) {
  const c = filter[i] ?? " ";
  if (fq) {
   if (/[$`\\]/.test(c)) return cmd; // expansion inside a quoted filter argument proves nothing
   if (c === fq) fq = "";
   else arg += c;
  } else if (c === '"' || c === "'") {
   fq = c;
   started = true;
  } else if (/\s/.test(c)) {
   if (started) args.push(arg);
   arg = "";
   started = false;
  } else if (/[$`\\;|<>&]/.test(c)) return cmd; // substitution, separator, or redirect in the filter
  else if (FILTER_ARG.test(c)) {
   arg += c;
   started = true;
  } else return cmd;
 }
 if (fq || args.length === 0 || !FILTER_READ[(args[0] ?? "").toLowerCase()]) return cmd;
 return cmd.slice(0, merge >= 0 ? merge : pipe).trim();
}
