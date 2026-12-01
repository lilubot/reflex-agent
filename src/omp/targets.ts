// OMP tool-call target extraction (#259): every edit argument shape yields its plain paths.
// Selectors (#260): the host lets a path carry a trailing `#tag` snapshot or `:range`/`:raw`
// line selector; rules and log rows see the bare path, never the selector.

const RANGE = /(?::(?:raw|-?\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*))+$/;
const TAG = /#[0-9A-Za-z]{1,8}$/;
const HEADER = /^\[([^\]\r\n]+)\]\s*$/;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const DIRECTIVE = /^\*\*\* (?:(?:Add|Update|Delete|Edit) File|Move to):\s*(.+?)\s*$/;
const MV = /^MV\s+(.+?)\s*$/;

/** A path without the host's trailing selector: `#tag` and `:range`/`:raw` forms. */
export function stripSelector(path: string): string {
 if (SCHEME.test(path)) return path; // scheme target: `h:8080` is a port, not a range
 let out = path;
 for (;;) {
  const range = RANGE.exec(out);
  if (range) { out = out.slice(0, range.index); continue; }
  const tag = TAG.exec(out);
  // a tag needs a name character before `#`; `dir/#1` is a path, never a tag
  if (tag && tag.index > 0 && out[tag.index - 1] !== "/" && out[tag.index - 1] !== "\\") { out = out.slice(0, tag.index); continue; }
  return out;
 }
}

/** Plain target paths of an OMP tool call, in order, deduped; empty when none. */
export function toolTargets(input: Record<string, unknown> | undefined): string[] {
 const out: string[] = [];
 const add = (v: unknown): void => {
  if (typeof v !== "string") return;
  const t = stripSelector(v);
  if (t !== "" && !out.includes(t)) out.push(t);
 };
 if (!input) return out;
 add(input.path);
 add(input.file_path);
 if (Array.isArray(input.paths)) for (const p of input.paths) add(p);
 if (Array.isArray(input.edits)) for (const e of input.edits) if (e !== null && typeof e === "object") add((e as Record<string, unknown>).rename); // patch-mode rename destination
 const body = input.input;
 if (typeof body === "string") {
  for (const line of body.split("\n")) {
   const header = HEADER.exec(line);
   if (header) { add(header[1]); continue; } // hashline edit header `[PATH#TAG]`
   const mv = MV.exec(line) ?? DIRECTIVE.exec(line);
   // a rename writes its destination; strip one pair of surrounding quotes
   if (mv) {
    const d = mv[1]!.replace(/ all$/, ""); // sloppy `*** Edit File: path all`
    add(d.length >= 2 && ((d.startsWith('"') && d.endsWith('"')) || (d.startsWith("'") && d.endsWith("'"))) ? d.slice(1, -1) : d);
   }
  }
 }
 return out;
}

/** The dispatch text of an OMP `task` call (#261): the non-empty `context`, then each non-empty
 * `tasks[i].task` in order, joined by a line holding only the record separator (\u001e) so rule
 * regexes can tell sections apart; undefined when no section survives. */
export function dispatchText(input: Record<string, unknown> | undefined): string | undefined {
 const sections: string[] = [];
 const context = input?.context;
 if (typeof context === "string" && context !== "") sections.push(context);
 const tasks = input?.tasks;
 if (Array.isArray(tasks)) {
  for (const t of tasks) {
   const task = t !== null && typeof t === "object" ? (t as Record<string, unknown>).task : undefined;
   if (typeof task === "string" && task !== "") sections.push(task);
  }
 }
 return sections.length > 0 ? sections.join("\n\u001e\n") : undefined;
}
