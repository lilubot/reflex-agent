// Pure tool-call target and dispatch text helpers for offline replay/tuning (zero src/omp imports).

const RANGE = /(?::(?:raw|-?\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*))+$/;
const TAG = /#[0-9A-Za-z]{1,8}$/;
const HEADER = /^\[([^\]\r\n]+)\]\s*$/;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const DIRECTIVE = /^\*\*\* (?:(?:Add|Update|Delete|Edit) File|Move to):\s*(.+?)\s*$/;
const MV = /^MV\s+(.+?)\s*$/;

export function stripSelector(path: string): string {
 if (SCHEME.test(path)) return path;
 let out = path;
 for (;;) {
  const range = RANGE.exec(out);
  if (range) { out = out.slice(0, range.index); continue; }
  const tag = TAG.exec(out);
  if (tag && tag.index > 0 && out[tag.index - 1] !== "/" && out[tag.index - 1] !== "\\") { out = out.slice(0, tag.index); continue; }
  return out;
 }
}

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
 if (Array.isArray(input.edits)) for (const e of input.edits) if (e !== null && typeof e === "object") add((e as Record<string, unknown>).rename);
 const body = input.input;
 if (typeof body === "string") {
  for (const line of body.split("\n")) {
   const header = HEADER.exec(line);
   if (header) { add(header[1]); continue; }
   const mv = MV.exec(line) ?? DIRECTIVE.exec(line);
   if (mv) {
    const d = mv[1]!.replace(/ all$/, "");
    add(d.length >= 2 && ((d.startsWith('"') && d.endsWith('"')) || (d.startsWith("'") && d.endsWith("'"))) ? d.slice(1, -1) : d);
   }
  }
 }
 return out;
}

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
