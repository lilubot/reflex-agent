// Claude Code session history → semantic rows for offline harvest, plus usage-only extraction
// shared by offline readers and the live SessionEnd hook (which never replays semantic rows).
import { resultText, toolFields } from "../claude-code/tools";
import type { LogRow } from "../types";
import { argKeys, capRow, scrubbedRow } from "./log";
import { createWorkTracker } from "./work";
import { aggregateUsage, normalizeUsage, validUsageNumber, type UsageObservation } from "./usage";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
/** text blocks joined with "\n"; a plain string is its own text */
const texts = (content: unknown): string =>
 typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (obj(c)?.type === "text" ? (str(obj(c)?.text) ?? "") : "")).filter(Boolean).join("\n") : "";

const mainEntry = (e: Obj): boolean =>
 e.isMeta !== true && e.isSidechain !== true && e.isCompactSummary !== true && typeof e.parent_tool_use_id !== "string";

/** `after` is the count of complete transcript lines at writer binding, not a timestamp. */
export interface ClaudeCodeSegment {
 session: string;
 after?: number;
}

/** Completion is supplied by the caller, never inferred from transcript EOF. */
export interface ClaudeCodeFinalizedSegment extends ClaudeCodeSegment {
 writer: string;
 startedAt?: number;
 endedAt: number;
}

/** Main-agent usage only. Split blocks replace by message.id; pre-cursor ids stay inherited.
 * Missing identity/completion or malformed input invalidates coverage, never a partial bill. */
export function claudeCodeSegmentUsage(lines: Iterable<string>, segment: ClaudeCodeSegment): { complete: boolean; usage: UsageObservation } {
 const after = segment.after ?? 0;
 if (!validUsageNumber(after, true)) return { complete: false, usage: {} };
 const inherited = new Set<string>();
 const messages = new Map<string, UsageObservation>();
 const pending = new Set<string>();
 let streamSession: string | undefined;
 let count = 0;
 let valid = true;
 for (const line of lines) {
  const before = count++ < after;
  if (!line.trim()) continue;
  let e: Obj | undefined;
  try {
   e = obj(JSON.parse(line));
  } catch {
   valid = false;
   continue;
  }
  if (!e) { valid = false; continue; }
  if (e.type === "system" && e.subtype === "init") streamSession = str(e.session_id);
  if (e.type !== "assistant" || !mainEntry(e)) continue;
  if ((str(e.sessionId) ?? str(e.session_id) ?? streamSession) !== segment.session) continue;
  const message = obj(e.message);
  const id = str(message?.id);
  if (before) {
   if (id) inherited.add(id);
   continue;
  }
  if (!id) { valid = false; continue; }
  if (inherited.has(id)) continue;
  const completed = message?.role === "assistant" && typeof message.stop_reason === "string" &&
   ["end_turn", "tool_use", "max_tokens", "stop_sequence", "pause_turn", "refusal"].includes(message.stop_reason);
  if (completed) {
   messages.set(id, normalizeUsage("claude-code", message));
   pending.delete(id);
  } else if (!messages.has(id)) pending.add(id);
 }
 const complete = valid && count >= after && pending.size === 0;
 return { complete, usage: complete ? aggregateUsage(messages.values()) : {} };
}

/**
 * A user entry's text as the prompt hook sees it: a slash command's wrapper becomes `/name args`; command output and
 * bash-mode wrappers are not prompts (""); a user interrupt is `null`: the turn ends without a Stop hook.
 */
function promptText(text: string): string | null {
 const t = text.trim();
 if (/^\[Request interrupted by user/.test(t)) return null;
 if (/^<(?:local-command-(?:stdout|stderr)|bash-(?:input|stdout|stderr))>/.test(t)) return "";
 const name = /<command-name>([^<]*)<\/command-name>/.exec(t)?.[1]?.trim();
 if (name !== undefined) {
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1]?.trim();
  return args ? `${name} ${args}` : name;
 }
 return text;
}

/**
 * One Claude Code transcript → the rows the Claude Code hooks would have logged for it (SPEC §9, §14), in file order.
 *
 * Reads both shapes Claude Code writes:
 * - session files (`~/.claude/projects/<slug>/<id>.jsonl`): every entry carries `sessionId` and `cwd`, and an assistant
 *   message is split into one line per content block, sharing `message.id`;
 * - `claude -p --output-format stream-json`: a `system`/`init` event carries `session_id` and `cwd`.
 *
 * Mapping, the same as the live hooks: a user prompt (string content or text blocks, not a `tool_result`) is a `prompt`
 * row; a `tool_use` block is a `tool` row with Claude Code names aliased and fields extracted as `toolFields` does; a
 * `tool_result` block is a `result` row for the tool its `tool_use_id` named (results of unseen calls are skipped). A
 * turn whose last assistant message is prose with no tool call ends in one `stop` row, before the next prompt or the end.
 *
 * Skipped: `isMeta` and `isCompactSummary` entries, subagent entries (`isSidechain` in session files,
 * `parent_tool_use_id` in stream-json: flows and stop gates act in the main agent only), local-command and bash-mode
 * output wrappers, summaries, results, malformed lines and anything before a session id and cwd are known. A slash
 * command's `<command-name>` wrapper is the prompt the user typed (`/name args`). A user interrupt ends the turn with no
 * stop row: Claude Code's Stop hook does not fire on an interrupt.
 * Result text: when the entry carries the structured `toolUseResult` (session files), it goes through `resultText`, as
 * the live hook's `tool_response` does (an edit logs only which file changed); otherwise the `tool_result` text.
 * Rows are always secret-scrubbed; `cap` adds the live 300-char writer cap, as `ompSessionRows` does. Stop rows always take
 * the live tail cap and `sourceTruncated` flag, whatever `cap` says (the same rule as `ompSessionRows`).
 */
export function claudeCodeSessionRows(lines: Iterable<string>, cap = true, workPattern = "", finalized?: ClaudeCodeFinalizedSegment): { session?: string; cwd?: string; rows: LogRow[] } {
 const transcript = finalized ? [...lines] : lines;
 let session: string | undefined;
 let cwd: string | undefined;
 const rows: LogRow[] = [];
 const work = createWorkTracker(workPattern);
 const writer = () => finalized?.writer ?? session ?? "";
 const push = (row: LogRow) => rows.push(scrubbedRow(work.stamp(writer(), row), cap));
 const calls = new Map<string, { tool: string; name: string }>(); // tool_use_id → canonical and Claude Code names
 let final: { id?: string; text: string; ts: number } | undefined;
 let toolMessage: string | undefined; // the message id of the last tool_use line: its later prose lines are not a final message
 const flush = () => {
  if (final && session !== undefined && cwd !== undefined) rows.push(capRow(work.stamp(writer(), { ts: final.ts, kind: "stop", text: final.text, sourceTruncated: false, session: writer(), root: cwd })));
  final = undefined;
 };
 let lineIndex = 0;
 for (const line of transcript) {
  const before = lineIndex++ < (finalized?.after ?? 0);
  let e: Obj | undefined;
  try {
   e = obj(JSON.parse(line));
  } catch {
   continue;
  }
  if (!e) continue;
  if (e.type === "system" && e.subtype === "init") {
   if (finalized && str(e.session_id) !== finalized.session) continue;
   flush();
   session = str(e.session_id) ?? session;
   calls.clear(); // a call of the previous session must not resolve under the new session's id and root
   cwd = str(e.cwd) ?? cwd;
   continue;
  }
  if (e.type !== "user" && e.type !== "assistant") continue;
  if (!mainEntry(e)) continue;
  const hostSession = str(e.sessionId) ?? str(e.session_id) ?? session;
  if (finalized && hostSession !== finalized.session) continue;
  session ??= hostSession;
  cwd ??= str(e.cwd);
  if (before) continue;
  const m = obj(e.message);
  if (!m || session === undefined || cwd === undefined) continue;
  const ts = Date.parse(String(e.timestamp)) || 0;
  const r = { session: writer(), root: cwd };
  if (e.type === "user") {
   const blocks = Array.isArray(m.content) ? m.content.map(obj) : [];
   const results = blocks.filter((b) => b?.type === "tool_result");
   for (const b of results) {
    const call = str(b?.tool_use_id);
    const seen = call === undefined ? undefined : calls.get(call);
    if (!seen) continue;
    // the structured response is the entry's, so it is only this block's when the entry holds one result
    const structured = results.length === 1 && e.toolUseResult !== undefined && b?.is_error !== true;
    const text = structured ? resultText(seen.name, e.toolUseResult).text : texts(b?.content);
    push({ ts, kind: "result", tool: seen.tool, error: b?.is_error === true, text, call: call!, ...r });
   }
   // the entry's text blocks are the user's prompt whether or not it also carries tool results
   const text = promptText(texts(m.content));
   if (text === null) final = undefined;
   else if (text) {
    flush();
    push({ ts, kind: "prompt", text, ...r });
   }
   continue;
  }
  if (!Array.isArray(m.content)) continue;
  const id = str(m.id);
  const prose = texts(m.content);
  if (m.content.some((b) => obj(b)?.type === "tool_use")) { final = undefined; toolMessage = id; }
  else if (prose && (id === undefined || id !== toolMessage)) final = final && id !== undefined && final.id === id ? { id, text: `${final.text}\n${prose}`, ts } : { id, text: prose, ts };
  for (const block of m.content) {
   const b = obj(block);
   const name = str(b?.name);
   if (b?.type !== "tool_use" || !name) continue;
   const f = toolFields(name, b.input);
   const args = argKeys(b.input);
   const call = str(b.id);
   if (call) calls.set(call, { tool: f.tool, name });
   push({ ts, kind: "tool", tool: f.tool, ...(f.command !== undefined ? { command: f.command } : {}), ...(f.path !== undefined ? { path: f.path } : {}), ...(args ? { args } : {}), ...(call ? { call } : {}), ...r });
  }
 }
 flush();
 if (finalized && str(finalized.writer) !== undefined && session === finalized.session && cwd !== undefined && validUsageNumber(finalized.endedAt, true)) {
  const extracted = claudeCodeSegmentUsage(transcript, finalized);
  if (extracted.complete) {
   const elapsed_ms = validUsageNumber(finalized.startedAt, true) ? Math.max(0, finalized.endedAt - finalized.startedAt) : undefined;
   push({ ts: finalized.endedAt, kind: "end", session: writer(), root: cwd, ...extracted.usage, ...(elapsed_ms !== undefined ? { elapsed_ms } : {}) });
  }
 }
 return { session: session === undefined ? undefined : writer(), cwd, rows };
}
