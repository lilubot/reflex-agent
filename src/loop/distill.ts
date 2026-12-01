import { machinePathProblem, parseReflex } from "../core/parse";
import { sha256 } from "../core/project";
import { DEFAULT_FIELD, type LogRow, type Proposal, type Reflex } from "../types";
import { ADMIT_SESSIONS, ADMIT_SUCCESS_SHARE, callKey, cleanCommand, errorSignature, failureEvidence, identityDigest, learnedPath, ownRows, PREVENT_FAIL_SHARE, rejectedIdentities, renderLearned } from "./learn";

// Distillation (SPEC §10.3): the model PROPOSES a generalized rule for a recurring failure
// cluster; the runtime validates it against the cluster's own evidence and publishes it only
// as a shadow create through normal review. A model answer never bypasses parse, evidence,
// dedupe, tombstones, trust, or outcome scoring.

const MAX_CLUSTERS = 10;
const MAX_BODY = 300;

export interface Cluster {
 /** 12-hex digest of tool + signature: the handle a distilled entry names */
 id: string;
 tool: string;
 sig: string;
 count: number;
 sessions: number;
 /** Distinct project-log namespaces in a pooled cluster. */
 projects: number;
 /** distinct raw error texts (as logged, capped at 300) */
 examples: string[];
 /** distinct cd-stripped failing commands; empty for path tools */
 failed: string[];
 /** cd-stripped commands that succeeded on the same tool within 3 same-session calls */
 after: string[];
 /** any failure or its call lacks a `root`: the evidence proves no worktree, so a distilled rule stays lane-less (issue #8) */
 rootless: boolean;
}

const push = (list: string[], value: string, cap: number): void => {
 if (value && list.length < cap && !list.includes(value)) list.push(value);
};

/**
 * Recurring error clusters this worktree logged in ≥2 sessions that no existing result rule already
 * covers, most sessions first: a lesson must transfer, and one session's storm is not one (§10.1).
 */
export function clusters(rows: LogRow[], opts: { root?: string; existing: Reflex[]; max?: number }): Cluster[] {
 const own = opts.root === undefined ? rows : ownRows(rows, opts.root);
 const callOf = new Map<string, Extract<LogRow, { kind: "tool" }>>();
 const errored = new Map<string, boolean>(); // callKey → its own result errored
 for (const r of own) {
  if (r.kind === "tool" && r.call !== undefined) callOf.set(callKey(r), r);
  if (r.kind === "result" && r.call !== undefined) errored.set(callKey(r), r.error);
 }
 const byKey = new Map<string, Cluster & { seen: Set<string>; projectKeys: Set<string> }>();
 for (let i = 0; i < own.length; i++) {
  const r = own[i]!;
  if (r.kind !== "result" || !r.error || r.call === undefined || !failureEvidence(r.text)) continue;
  const call = callOf.get(callKey(r));
  if (!call) continue;
  const sig = errorSignature(r.text);
  if (sig === undefined) continue; // git chatter with no error:/fatal: line never clusters (issue #35)
  const key = `${r.tool}\u0000${sig}`;
  let c = byKey.get(key);
  if (!c) {
   c = { id: sha256(key).slice(0, 12), tool: r.tool, sig, count: 0, sessions: 0, projects: 0, examples: [], failed: [], after: [], rootless: false, seen: new Set(), projectKeys: new Set() };
   byKey.set(key, c);
  }
  c.count++;
  if (r.root === undefined || call.root === undefined) c.rootless = true;
  c.seen.add(r.session ?? "");
  c.projectKeys.add(opts.root === undefined ? (r.session ?? "").split("\u0000", 1)[0]! : "");
  push(c.examples, r.text, 5);
  if (call.command !== undefined) push(c.failed, cleanCommand(call.command), 3);
  // what the same session ran next on this tool and succeeded with: context, not a verdict
  let calls = 0;
  for (let j = i + 1; j < own.length && calls < 3; j++) {
   const t = own[j]!;
   if (t.kind !== "tool" || t.session !== r.session || t.tool !== r.tool || t.call === undefined) continue;
   calls++;
   const cmd = cleanCommand(t.command ?? "");
   if (errored.get(callKey(t)) === false && cmd && !/[\r\n]/.test(cmd) && cmd.length <= 200) push(c.after, cmd, 3);
  }
 }
 return [...byKey.values()]
  .map(({ seen, projectKeys, ...c }) => ({ ...c, sessions: seen.size, projects: projectKeys.size }))
  // a result rule that already matches every example covers the cluster
  .filter((c) => c.sessions >= ADMIT_SESSIONS && !opts.existing.some((x) => x.on === "result" && x.match.kind === "regex" && c.examples.every((e) => x.match.kind === "regex" && x.match.regex.test(e))))
  .sort((a, b) => b.projects - a.projects || b.sessions - a.sessions || b.count - a.count || (a.id < b.id ? -1 : 1))
  .slice(0, opts.max ?? MAX_CLUSTERS);
}

/**
 * Evidence over the worktree's own rows (SPEC §10.3; rootless legacy rows count as own): the ≤5 examples it was written from
 * prove nothing about what else it fires on. A result regex must hit host-flagged failures in ≥2
 * sessions and success output in at most 10% of its matches; a command regex must match failing
 * calls in ≥2 sessions, and at least 60% of the correlated calls it matches must have failed.
 * Returns the problem, or undefined when admitted.
 */
function unsupported(on: "result" | "tool", regex: RegExp, rows: LogRow[]): string | undefined {
 const failedIn = new Set<string>();
 let failures = 0;
 let successes = 0;
 const count = (error: boolean, session: string | undefined) => {
  if (!error) return void successes++;
  failures++;
  failedIn.add(session ?? "");
 };
 if (on === "result") {
  for (const r of rows) if (r.kind === "result" && regex.test(r.text.slice(0, 20_000))) count(r.error, r.session);
 } else {
  const errored = new Map<string, boolean>();
  for (const r of rows) if (r.kind === "result" && r.call !== undefined) errored.set(callKey(r), r.error);
  for (const r of rows) {
   if (r.kind !== "tool" || r.command === undefined || r.call === undefined) continue;
   const error = errored.get(callKey(r));
   if (error !== undefined && regex.test(r.command)) count(error, r.session);
  }
 }
 const total = failures + successes;
 if (failedIn.size < ADMIT_SESSIONS) return `regex matches failures in ${failedIn.size} session(s) of the log; needs ${ADMIT_SESSIONS}`;
 if (on === "result" && successes > ADMIT_SUCCESS_SHARE * total) return `regex also matches success output (${successes}/${total})`;
 if (on === "tool" && failures < PREVENT_FAIL_SHARE * total) return `regex matches commands that mostly succeed (${successes}/${total} succeeded)`;
 return undefined;
}

/**
 * Issue #73 (b): a result rule's only scope is its regex, and its advice is about its cluster's
 * tool. When the regex also matches other tools' host-flagged failures in the log, it fires
 * where the advice is wrong; more than 10% foreign failures rejects (exactly 10% stays).
 */
function offTool(regex: RegExp, rows: LogRow[], tool: string): string | undefined {
 let failures = 0;
 let foreign = 0;
 for (const r of rows) {
  if (r.kind !== "result" || !r.error || !regex.test(r.text.slice(0, 20_000))) continue;
  failures++;
  if (r.tool !== tool) foreign++;
 }
 return 10 * foreign > failures ? `regex matches other tools' failures (${foreign}/${failures})` : undefined;
}

/**
 * The request handed to the live agent: evidence per cluster, the answer contract, and where the answer goes.
 * `reply: "file"` (default) asks the agent to write `answerPath`; `reply: "stdout"` is for a tool-free
 * model run that cannot write files: it asks for the JSON array as its whole reply and the trusted caller
 * records it (the model never touches the filesystem).
 */
export function brief(list: Cluster[], answerPath: string, pooled = false, reply: "file" | "stdout" = "file"): string {
 const lines = [
  pooled ? "Reflex distill request. Below are recurring failure clusters pooled from every project's Reflex log." :
   "Reflex distill request. Below are recurring failure clusters from this project's Reflex log.",
  pooled ? "For each cluster with a reusable harness/tool-usage lesson, propose ONE rule. Prefer evidence spanning projects; skip clusters with no real lesson." :
   "For each cluster with a reusable, project-specific lesson, propose ONE rule. Skip clusters with no real lesson.",
  reply === "stdout" ?
   "You have no tools. Reply with ONLY a JSON array as your entire response — no prose, no code fence, no file writes; the runner records your reply. Reply [] when no cluster has a real lesson." :
   `Write a JSON array (overwrite the file) to: ${answerPath}`,
  'Entry shape: {"cluster": "<id>", "on": "result" | "tool", "match": "<regex>", "body": "<hint, at most 300 chars>"}',
  "Contract the runtime enforces before anything is published (as a shadow rule, through /reflex review):",
  "- on: result → the regex runs against the error text and must match EVERY example of its cluster.",
  "- on: tool → the regex runs against the command and must match EVERY failing command and NONE of the successful follow-ups.",
  `- Across ${pooled ? "the pooled project logs" : "this worktree's own rows in the log"} the regex must match failures in at least 2 sessions; a result regex may match success output at most 10% of the time, and a tool regex must guard calls that failed at least 60% of the time.`,
  "- A result regex must stay on its cluster's tool: it may not match other tools' failures beyond 10% of its failure matches, and one matcher must not carry two bodies (a repeated matcher with a different body is rejected).",
  "- Prefer on: tool when the failing commands share a recognizable form: the hint then arrives before the mistake instead of after it.",
  "- Regex is case-insensitive, at most 300 chars. The body tells a future agent what to do instead, without machine-specific paths.",
  ...(reply === "stdout" ? [] : ["When the file is written, tell the user to run /reflex review."]),
 ];
 for (const c of list) {
  lines.push("", `## ${c.id} — ${c.tool}, ${c.count} failures in ${c.sessions} session(s)`);
  for (const e of c.examples) lines.push(`example: ${JSON.stringify(e)}`);
  for (const f of c.failed) lines.push(`failed command: ${JSON.stringify(f)}`);
  for (const a of c.after) lines.push(`then succeeded: ${JSON.stringify(a)}`);
 }
 return lines.join("\n");
}

/**
 * Validated create proposals from a distill answer, plus one problem line per rejected entry.
 * Every accepted entry parses, uses its event's default field, matches its cluster's evidence,
 * and is new (not an existing identity, not tombstoned by an outcome verdict — with
 * `rejectedRoot`, only that root's and rootless verdicts tombstone). A `result` entry must also
 * keep its cluster's tool: its regex may not match other tools' failures beyond 10% of its
 * failure matches (#73 b), and one effective matcher must not carry two bodies — contested
 * entries are all rejected, and an existing rule with the same matcher and a different body
 * rejects the entry (#73 a).
 */
export function distilled(
 raw: string,
 list: Cluster[],
 opts: { learnedDir: string; key: string; existing: Reflex[]; rows: LogRow[]; now?: number; lane?: string; rejectedRoot?: string; root?: string },
): { proposals: Proposal[]; problems: string[] } {
 const problems: string[] = [];
 // one scoped row set for every whole-log gate (#73 b shares it with unsupported)
 const own = opts.root === undefined ? opts.rows : ownRows(opts.rows, opts.root);
 const accepted: { i: number; on: "result" | "tool"; field: string; source: string; body: string; proposal: Proposal }[] = [];
 let entries: unknown;
 try {
  entries = JSON.parse(raw);
 } catch (e) {
  return { proposals: [], problems: [`answer is not JSON: ${e instanceof Error ? e.message : String(e)}`] };
 }
 if (!Array.isArray(entries)) return { proposals: [], problems: ["answer is not a JSON array"] };
 const byId = new Map(list.map((c) => [c.id, c]));
 const seen = new Set(opts.existing.map(identityDigest));
 const rejected = rejectedIdentities(opts.rows, opts.rejectedRoot);
 entries.forEach((entry, i) => {
  const e = entry as Record<string, unknown> | null;
  const at = `entry ${i + 1}`;
  if (!e || typeof e !== "object" || typeof e.cluster !== "string" || typeof e.match !== "string" || typeof e.body !== "string") {
   problems.push(`${at}: needs string cluster, match, body`);
   return;
  }
  const c = byId.get(e.cluster);
  if (!c) return void problems.push(`${at}: unknown cluster ${e.cluster}`);
  if (e.on !== "result" && e.on !== "tool") return void problems.push(`${at}: on must be result or tool`);
  const on: "result" | "tool" = e.on === "result" ? "result" : "tool";
  if (e.match.startsWith("llm:")) return void problems.push(`${at}: distillation requires a deterministic regex`);
  const body = e.body.replace(/\s+/g, " ").trim();
  if (!body || body.length > MAX_BODY) return void problems.push(`${at}: body must be 1-${MAX_BODY} chars`);
  const field = DEFAULT_FIELD[on];
  const source = e.match.startsWith(`${field}~`) ? e.match.slice(field.length + 1) : e.match;
  const pathProblem = machinePathProblem(source) ?? machinePathProblem(body);
  if (pathProblem) return void problems.push(`${at}: ${pathProblem}`);
  const candidate = { on, field, source, body, ts: opts.now ?? Date.now(), tool: "distill", sig: c.sig };
  const lane = c.rootless ? undefined : opts.lane;
  const path = learnedPath(opts.learnedDir, candidate, lane);
  const content = renderLearned(candidate, opts.key, lane);
  const parsed = parseReflex(content, path, "project");
  if ("message" in parsed) return void problems.push(`${at}: ${parsed.message}`);
  if (parsed.match.kind !== "regex") return void problems.push(`${at}: distillation requires a deterministic regex`);
  const matcher = parsed.match;
  const hits = (s: string) => matcher.regex.test(s.slice(0, 20_000));
  if (on === "result" && !c.examples.every(hits)) return void problems.push(`${at}: regex misses an example of ${c.id}`);
  if (on === "tool") {
   if (c.failed.length === 0) return void problems.push(`${at}: ${c.id} has no failing commands for a tool rule`);
   if (!c.failed.every(hits)) return void problems.push(`${at}: regex misses a failing command of ${c.id}`);
   if (c.after.some(hits)) return void problems.push(`${at}: regex also matches a successful follow-up`);
  }
  const weak = unsupported(on, parsed.match.regex, own);
  if (weak) return void problems.push(`${at}: ${weak}`);
  if (on === "result") {
   const off = offTool(parsed.match.regex, own, c.tool);
   if (off) return void problems.push(`${at}: ${off}`);
  }
  const id = identityDigest(parsed);
  if (rejected.has(id)) return void problems.push(`${at}: identity was rejected by an earlier outcome verdict`);
  if (seen.has(id)) return; // already a rule, or a duplicate entry: nothing to report
  seen.add(id);
  accepted.push({ i: i + 1, on, field: parsed.match.field ?? DEFAULT_FIELD[on], source: parsed.match.source, body, proposal: { kind: "create", path, reason: `distilled: ${on} rule for cluster ${c.id} — ${body.slice(0, 80)}`, content } });
 });
 // #73 a: a result matcher is the rule's whole scope, so an effective matcher (field + source)
 // must not carry two bodies. Every entry contesting a matcher is rejected. Against existing rules
 // (bodies whitespace-collapsed, like the entry): same body is a duplicate the raw-body identity
 // dedupe can miss, so it is dropped silently; a different body rejects the entry.
 // Matchers compile with the `i` flag: fold literals, keep escapes (`\s` ≠ `\S`).
 const fold = (source: string): string => source.replace(/\\.|[^\\]+/gs, (m) => (m[0] === "\\" ? m : m.toLowerCase()));
 const keep = new Set(accepted.map((_, idx) => idx));
 const byMatcher = new Map<string, number[]>();
 accepted.forEach((a, idx) => {
  if (a.on !== "result") return;
  const key = `${a.on}\u0000${a.field}\u0000${fold(a.source)}`;
  const group = byMatcher.get(key);
  if (group) group.push(idx);
  else byMatcher.set(key, [idx]);
 });
 for (const idxs of byMatcher.values()) {
  if (idxs.length < 2) continue;
  for (const idx of idxs) keep.delete(idx);
  const names = idxs.map((idx) => accepted[idx]!.i);
  problems.push(`entries ${names.length === 2 ? `${names[0]} and ${names[1]}` : names.join(", ")}: same matcher with different bodies; ${names.length === 2 ? "both" : "all"} rejected`);
 }
 for (const [idx, a] of accepted.entries()) {
  if (!keep.has(idx) || a.on !== "result") continue;
  const sameMatcher = opts.existing.filter(
   (x) => x.on === "result" && x.match.kind === "regex" && (x.match.field ?? DEFAULT_FIELD[x.on]) === a.field && fold(x.match.source) === fold(a.source),
  );
  if (sameMatcher.length === 0) continue;
  keep.delete(idx);
  if (sameMatcher.some((x) => x.body.replace(/\s+/g, " ").trim() === a.body)) continue;
  problems.push(`entry ${a.i}: matcher already used by existing rule ${sameMatcher[0]!.id} with a different body`);
 }
 return { proposals: accepted.filter((_, idx) => keep.has(idx)).map((a) => a.proposal), problems };
}
