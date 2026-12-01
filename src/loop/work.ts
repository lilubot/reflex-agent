// Work correlation (SPEC §9): which unit of work a log row belongs to, bound per writer session from
// a configured pattern. Correlation metadata only: mining, delivery, holdout and verdicts never read it.
import { INPUT_CAP } from "../core/evaluate";
import { parseMatcher } from "../core/parse";
import type { LogRow } from "../types";
import { scrub } from "./scrub";

/** Rows that carry a binding; `session`, `end`, `override` and `verdict` rows never do. */
export const WORK_KINDS: ReadonlySet<string> = new Set(["prompt", "stop", "tool", "result", "fired", "flow"]);
const VALUE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
/** The evaluator's input cap: only this prefix of a prompt is searched, the same bound rule matching uses. */
const WINDOW = INPUT_CAP;
/** A match or capture ending this close to the edge of a truncated window may be an id the window cut: it binds nothing. */
const GUARD = 256;

export interface WorkBinding {
 thread: string;
 task?: string;
}

/** An identifier the scrubber leaves alone: a value that would be redacted is never logged as an id. */
const validValue = (v: unknown): v is string => typeof v === "string" && VALUE.test(v) && scrub(v) === v;

/** Reader validity: no fields, or valid values with `task` only beside `thread`. */
export function validWorkFields(row: { thread?: unknown; task?: unknown }): boolean {
 if (row.thread === undefined) return row.task === undefined;
 return validValue(row.thread) && (row.task === undefined || validValue(row.task));
}

/** A copy of a record's binding when it is valid and has a `thread`; otherwise undefined. An invalid
 * record is dropped whole (an invalid `task` never degrades into a thread-only binding). */
export function bindingOf(record: { thread?: unknown; task?: unknown }): WorkBinding | undefined {
 if (typeof record.thread !== "string" || !validWorkFields(record)) return undefined;
 return typeof record.task === "string" ? { thread: record.thread, task: record.task } : { thread: record.thread };
}

/** Valid subagent identity fields for a row (SPEC §9): each value passes the work-id rule; `parent` only beside `agent`. */
export function agentFields(agent: unknown, parent: unknown): { agent?: string; parent?: string } {
 if (!validValue(agent)) return {};
 return validValue(parent) ? { agent, parent } : { agent };
}

/** `workPattern` as configured, or "" (off) unless it is a bare shared-dialect source (no `match:`
 * style `field~` prefix) with exactly one named group `thread`, at most one `task`, and no other. */
export function effectiveWorkPattern(value: unknown): string {
 if (typeof value !== "string" || value === "") return "";
 if (/^[a-z_]+~/.test(value)) return ""; // `text~…` copied from a rule would otherwise match a literal "text~"
 if (typeof parseMatcher(`text~${value}`) === "string") return "";
 let names: string[];
 try {
  // an empty trailing alternative always matches, so `groups` lists every named group
  names = Object.keys(new RegExp(`(?:${value})|`, "i").exec("")?.groups ?? {});
 } catch {
  return "";
 }
 const count = (name: string): number => value.split(`(?<${name}>`).length - 1;
 if (!names.includes("thread") || names.some((n) => n !== "thread" && n !== "task")) return "";
 if (count("thread") !== 1 || count("task") > 1) return "";
 return value;
}

/** The first match only; an invalid first match, or one that may have been cut by the window, binds nothing. */
function bind(regex: RegExp, text: string): WorkBinding | undefined {
 const m = regex.exec(text.slice(0, WINDOW));
 if (!m) return undefined;
 // a lookahead capture can end past its (even zero-width) match, so the guard judges every end
 const ends = [m.index + m[0].length, m.indices?.groups?.thread?.[1] ?? 0, m.indices?.groups?.task?.[1] ?? 0];
 if (text.length > WINDOW && Math.max(...ends) > WINDOW - GUARD) return undefined;
 const thread = m.groups?.thread;
 const task = m.groups?.task;
 if (!validValue(thread) || (task !== undefined && !validValue(task))) return undefined;
 return task === undefined ? { thread } : { thread, task };
}

export interface WorkTracker {
 /** `row` with the writer session's binding attached; a prompt row first updates the binding,
  * matching `matchText` (the host's raw prompt) when the row holds a trimmed copy. */
 stamp<T extends LogRow>(session: string, row: T, matchText?: string): T;
 /** The binding the last stamped writer session holds (a host that restarts per event persists it). */
 binding(): WorkBinding | undefined;
}

/** One tracker per writer: the binding clears whenever the writer session id changes. `restore`
 * resumes a binding a previous process of the same writer held; an invalid one is ignored. */
export function createWorkTracker(pattern: string, restore?: { session: string; binding: WorkBinding }): WorkTracker {
 const source = effectiveWorkPattern(pattern);
 const regex = source ? new RegExp(source, "di") : undefined; // `d`: capture ends for the guard
 let binding = regex && restore ? bindingOf(restore.binding) : undefined;
 let session = binding ? restore?.session : undefined;
 return {
  binding: () => binding,
  stamp<T extends LogRow>(writer: string, row: T, matchText?: string): T {
   if (writer !== session) {
    session = writer;
    binding = undefined;
   }
   if (!regex || !WORK_KINDS.has(row.kind)) return row;
   if (row.kind === "prompt") binding = bind(regex, matchText ?? row.text) ?? binding;
   // the tracker owns both fields: whatever a row already carried is replaced by the binding, or dropped
   const { thread: _thread, task: _task, ...bare } = row as T & { thread?: string; task?: string };
   if (!binding) return bare as T;
   return { ...bare, thread: binding.thread, ...(binding.task !== undefined ? { task: binding.task } : {}) } as T;
  },
 };
}
