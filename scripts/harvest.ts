// `bun scripts/harvest.ts [options]` — DRY RUN: mine OMP (or, with --claude-code, Claude Code) session history with the live miner
// and print what it would propose. Reads only; writes nothing (no logs, no learned files).
//
//   --dir <path>        sessions root (default ~/.omp/agent/sessions; with --claude-code, ~/.claude/projects)
//   --claude-code       read Claude Code session transcripts instead of OMP sessions (Phase B §3.1)
//   --limit <n>         newest n session files (default 300)
//   --since <days>      only files modified in the last <days>
//   --until <iso>       only files last modified before this time
//   --project <text>    filter sessions by cwd or remote
//   --work-pattern <re> bind rows to ledger work like a live writer with this workPattern (SPEC §9/§10)
//   --by-cwd            mine each worktree on its own (live-faithful lanes); default pools a repo's worktrees
//   --all               pool every project into one evidence pool (cross-project / harness lessons)
//   --full              do not apply the live 300-char field cap (secret scrubbing always applies)
//   --clusters          also list the top recurring error clusters no candidate covers
//   --why               list every candidate admission dropped, with its gate and counts
//   --eval [share]      backtest: mine each pool's oldest <share> of sessions (default 0.7), replay the
//                       rest and score every fire; --fired lists fired candidates, --detail all of them
//   --brief <file>      with --eval: append a distill brief of each pool's training clusters to <file>
//   --answers <file>    with --eval: validate a distill answer (product path) and backtest its rules
//   --admit             with --answers: admit distilled rules on the first half of held-out sessions
//                       (helpful > 0, wrong = 0) and score everything on the second half only
//   --emit <dir>        with --answers: write the admitted rule files to <dir> (stale .md files removed)
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseReflex } from "../src/core/index.ts";
import { brief, clusters, distilled } from "../src/loop/distill.ts";
import { type HistoryGroup, loadHistory } from "../src/loop/harvest.ts";
import { learn, type Rejection } from "../src/loop/learn.ts";
import { addTo as add, idfWeight, kindOf, replay, tally, type Tally } from "../src/loop/replay.ts";
import { scrubRule } from "../src/loop/scrub.ts";
import { effectiveWorkPattern } from "../src/loop/work.ts";
import { type LogRow, type Reflex } from "../src/types.ts";

const argv = process.argv.slice(2);
// The Hermes export source was removed. Refuse it before any history is read:
// the parser ignores unknown flags, so an old invocation would silently mine the OMP store instead,
// and with --emit prune rules emitted from a different corpus.
if (argv.includes("--hermes")) throw new Error("--hermes was removed with the Hermes runtime; harvest mines OMP sessions, or Claude Code transcripts with --claude-code");
const opt = (name: string): string | undefined => {
 const i = argv.indexOf(name);
 return i >= 0 ? argv[i + 1] : undefined;
};
const byCwd = argv.includes("--by-cwd");
const pool = byCwd ? "cwd" : argv.includes("--all") ? "all" : "repo";
const started = Date.now();
const untilArg = opt("--until");
const untilTs = untilArg === undefined ? undefined : Date.parse(untilArg);
if (untilTs !== undefined && Number.isNaN(untilTs)) throw new Error(`--until expects a valid timestamp, got: ${untilArg}`);
const evalNext = argv.includes("--eval") ? argv[argv.indexOf("--eval") + 1] : undefined;
const explicitShare = evalNext !== undefined && !evalNext.startsWith("--") ? Number(evalNext) : undefined;
if (explicitShare !== undefined && (!Number.isFinite(explicitShare) || explicitShare <= 0 || explicitShare >= 1))
 throw new Error(`--eval expects a share strictly between 0 and 1, got: ${evalNext}`);
const share = explicitShare ?? 0.7;
const limitArg = opt("--limit");
const limit = argv.includes("--limit") ? Number(limitArg) : 300;
if (!Number.isInteger(limit) || limit <= 0) throw new Error(`--limit expects a positive integer, got: ${limitArg ?? "no operand"}`);
const sinceArg = opt("--since");
if (argv.includes("--since") && (sinceArg === undefined || !Number.isFinite(Number(sinceArg)) || Number(sinceArg) < 0))
 throw new Error(`--since expects a non-negative number of days, got: ${sinceArg ?? "no operand"}`);
const workArg = opt("--work-pattern");
if (argv.includes("--work-pattern") && (workArg === undefined || workArg.startsWith("--") || effectiveWorkPattern(workArg) === ""))
 throw new Error(`--work-pattern expects a work pattern (a regex with a named group thread; SPEC §10), got: ${workArg ?? "no operand"}`);
const historyOptions = {
 limit,
 since: sinceArg === undefined ? undefined : Date.now() - Number(sinceArg) * 86_400_000,
 until: untilTs,
 project: opt("--project"),
 pool,
 full: argv.includes("--full"),
 workPattern: workArg,
};
const answersArg = opt("--answers");
let answersText: string | undefined; // read once here: an unreadable answer file must fail before any processing or output
if (argv.includes("--answers")) {
 if (answersArg === undefined || answersArg.startsWith("--")) throw new Error(`--answers expects the path to a readable distill answer file, got: ${answersArg ?? "no operand"}`);
 try {
  answersText = readFileSync(answersArg, "utf8");
 } catch (error) {
  throw new Error(`--answers could not be read (${answersArg}: ${error instanceof Error ? error.message : String(error)}): no distill answer loaded`);
 }
}
const claudeCode = argv.includes("--claude-code");
if (argv.includes("--dir") && opt("--dir") === undefined) throw new Error("--dir expects a sessions directory");
const dir = opt("--dir") ?? (claudeCode ? join(homedir(), ".claude", "projects") : join(homedir(), ".omp", "agent", "sessions"));
if (!existsSync(dir)) throw new Error(`--dir expects an existing sessions directory, got: ${dir}`);
const history = loadHistory({ ...historyOptions, format: claudeCode ? "claude-code" : "omp", dir });
const loadedIn = Date.now() - started;
const rowsOf = (g: { sessions: { rows: LogRow[] }[] }): LogRow[] => g.sessions.flatMap((s) => s.rows);
const rootOf = (g: HistoryGroup): string => (byCwd ? g.label : "harvest");
const bound = history.groups.flatMap((g) => g.sessions).filter((s) => s.rows.some((r) => "thread" in r)).length;
const footer = `read ${history.read} session files (of ${history.files}; ${history.skippedLarge} skipped >64 MiB) → ${history.groups.length} ${pool === "cwd" ? "worktrees" : "pools"}` +
 (workArg === undefined ? "" : `; work: ${bound} of ${history.read} sessions bound`);

function dryRun(): void {
 let total = 0;
 let errors = 0;
 const dropped: Record<Rejection["gate"], number> = { sessions: 0, precision: 0, remedy: 0, conflict: 0, futility: 0, delta: 0, "host-refusal": 0 };
 for (const g of history.groups) {
  const rows = rowsOf(g);
  const errs = rows.filter((r) => r.kind === "result" && r.error).length;
  errors += errs;
  const why = new Map<string, Rejection>(); // one entry per matcher + remedy; mining re-derives repeats
  const proposals = learn(rows, { root: rootOf(g), learnedDir: "(dry-run)", key: "dry-run", existing: [], why: (r) => why.set(`${r.source}\n${r.body}`, r) });
  for (const r of why.values()) dropped[r.gate]++;
  total += proposals.length;
  console.log(`\n== ${g.label}  sessions=${g.sessions.length} worktrees=${g.roots.size} rows=${rows.length} errors=${errs} candidates=${proposals.length} dropped=${why.size}`);
  for (const p of proposals) {
   if (p.kind !== "create") continue;
   console.log(`  + ${p.reason}\n    match ${/^match: (.*)$/m.exec(p.content)?.[1] ?? ""}`);
  }
  if (argv.includes("--why")) {
   for (const r of why.values()) console.log(`  - [${r.gate}] ${r.detail}\n    match ${r.source.slice(0, 110)}\n    ${r.body.slice(0, 150)}`);
  }
  if (argv.includes("--clusters")) {
   // the run's own proposals count as coverage: the same render → parseReflex round-trip
   // learn() validates its creates with
   const existing = proposals.flatMap((p) => (p.kind === "create" ? [p] : [])).map((p) => parseReflex(p.content, p.path, "project")).flatMap((r) => ("message" in r ? [] : [r]));
   for (const c of clusters(rows, { root: rootOf(g), existing }).slice(0, 5)) console.log(`  ? ${c.tool} x${c.count} in ${c.sessions} sessions: ${c.sig.slice(0, 110)}`);
  }
 }
 const single = history.groups.filter((g) => g.sessions.length < 2).length;
 console.log(`\n${footer} (${single} with one session), ${errors} error results, ${total} candidates, dropped ${JSON.stringify(dropped)}, ${((Date.now() - started) / 1000).toFixed(1)}s`);
}


/**
 * Time-split backtest. Hints mined from the older sessions of each pool are replayed over its newer
 * sessions exactly as the runtime would fire them (result rules on host-flagged errors only, once
 * per session). Each fire is judged by what the agent did next:
 * - fix: helpful if a later same-tool call sharing ≥half the remedy's IDF-weighted tokens succeeded
 *   (saved = the same-tool failures in between); wrong if such a call failed; neutral if never tried.
 *   IDF weighting keeps ubiquitous tokens (`uv run pytest -q | tail`) from passing as adoption.
 * - stuck: helpful if the identical call was retried and failed again (saved = futile retries);
 *   wrong if the identical retry succeeded (the error was transient); neutral if never retried.
 * - prevention and distilled tool rules: helpful if the guarded call failed, wrong if it succeeded.
 * - distilled result advice: helpful if the session went on to repeat a matching failure (saved =
 *   repeats); wrong when the next same-tool call was an UNCHANGED retry — the same cleaned command
 *   and identical `args` key sets (§9, #64) — that passed: a transient error the advice addressed
 *   nothing. Path tools never qualify (their body is not logged), nor does a different command.
 * - argument delta: helpful if the NEXT same-tool call applied the delta (every added key present,
 *   every removed key absent — and differing from the failing call) and succeeded; wrong if it
 *   applied the delta and failed; neutral if not applied or the outcome is unknown.
 * - command-token delta (#74): same verdicts by the NEXT same-tool call's cleaned command —
 *   same leading token, every added flag unit present as a unit (the flag immediately
 *   followed by its value, or the "=" spelling), every removed unit likewise absent as a
 *   unit (judged by the same rule, whichever spelling it used), and a change from the
 *   failing command; key-delta scoring is unchanged.
 * - path fix / correction: fired, not judged (neutral).
 * Proxy, not proof: a helpful verdict means the hint matched what eventually worked.
 *
 * `--admit` splits the held-out sessions in time: distilled rules are admitted on the first half
 * (helpful > 0, wrong = 0) and every number reported comes from the second half, so selection never
 * sees the sessions it is scored on. `--emit <dir>` writes the admitted rule files there.
 */
function backtest(): void {
 const total = tally();
 const kinds: Record<string, Tally> = {};
 let candidates = 0;
 let errors = 0;
 let covered = 0;
 let mineMs = 0;
 let pools = 0;
 const detail: string[] = [];
 const admitting = argv.includes("--admit");
 const emitDir = opt("--emit");
 const emitted = new Map<string, string>(); // file name → content
 const admission = { offered: 0, admitted: 0 };
 for (const g of history.groups) {
  if (g.sessions.length < 4) continue;
  pools++;
  const cut = Math.floor(g.sessions.length * share);
  const train = rowsOf({ sessions: g.sessions.slice(0, cut) });
  const held = g.sessions.slice(cut);
  const t0 = performance.now();
  const proposals = learn(train, { root: rootOf(g), learnedDir: "(eval)", key: "eval", existing: [] });
  mineMs += performance.now() - t0;
  const rules: Reflex[] = [];
  for (const p of proposals) {
   if (p.kind !== "create") continue;
   const r = parseReflex(p.content, p.path, "project");
   if (!("message" in r)) rules.push({ ...r, state: "active" });
  }
  /** distilled rule → its proposal file (what `--emit` writes) */
  const distilledRules = new Map<Reflex, { path: string; content: string }>();
  if (argv.includes("--brief") || argv.includes("--answers")) {
   const list = clusters(train, { root: rootOf(g), existing: rules, max: 40 });
   const briefPath = opt("--brief");
   if (briefPath) appendFileSync(briefPath, `${brief(list, opt("--answers") ?? "(answers file)")}\n\n# pool: ${g.label}\n\n`);
   if (answersText !== undefined) {
    const { proposals: extra, problems } = distilled(answersText, list, { learnedDir: "(eval)", key: "eval", existing: rules, rows: train });
    for (const p of problems) if (!p.includes("unknown cluster")) console.log(`  distill: ${p}`);
    for (const p of extra) {
     if (p.kind !== "create") continue;
     const r = parseReflex(p.content, p.path, "project");
     if (!("message" in r)) distilledRules.set({ ...r, state: "active" }, { path: p.path, content: p.content });
    }
   }
  }
  const weight = idfWeight(g.sessions);
  let scored = held;
  if (admitting && distilledRules.size > 0) {
   const half = Math.floor(held.length / 2);
   const onValidation = new Map<Reflex, Tally>([...distilledRules.keys()].map((r) => [r, tally()]));
   replay(held.slice(0, half), [...distilledRules.keys()], new Set(distilledRules.keys()), weight, {
    fire: (rule, v, saved) => add(onValidation.get(rule)!, v, saved, rule.body.length),
    error: () => { },
   });
   admission.offered += distilledRules.size;
   for (const [rule, t] of onValidation) {
    const keep = t.helpful > 0 && t.wrong === 0;
    console.log(`  admit ${keep ? "+" : "-"} ${t.fires}f ${t.helpful}h ${t.wrong}w | ${(rule.match.kind === "regex" ? rule.match.source : rule.match.kind === "and" ? rule.match.matchers.map((m) => m.source).join(",") : rule.match.predicate).slice(0, 70)}`);
    if (!keep) distilledRules.delete(rule);
   }
   admission.admitted += distilledRules.size;
   scored = held.slice(half);
  }
  for (const [, file] of distilledRules) emitted.set(basename(file.path), file.content);
  rules.push(...distilledRules.keys());
  candidates += rules.length;
  const perRule = new Map<Reflex, Tally>(rules.map((r) => [r, tally()]));
  replay(scored, rules, new Set(distilledRules.keys()), weight, {
   fire: (rule, v, saved) => {
    const k = distilledRules.has(rule) ? `distill-${rule.on}` : kindOf(rule.body);
    add(total, v, saved, rule.body.length);
    add((kinds[k] ??= tally()), v, saved, rule.body.length);
    add(perRule.get(rule)!, v, saved, rule.body.length);
   },
   error: (hit) => {
    errors++;
    if (hit) covered++;
   },
  });
  for (const [r, t] of perRule) {
   if (t.fires > 0 || argv.includes("--detail")) detail.push(`  ${t.fires}f ${t.helpful}h ${t.wrong}w ${t.neutral}n saved=${t.saved} | ${kindOf(r.body)} | ${(r.match.kind === "regex" ? r.match.source : r.match.kind === "and" ? r.match.matchers.map((m) => m.source).join(",") : r.match.predicate).slice(0, 70)} | ${r.body.slice(0, 90)} [${g.label.slice(-30)}]`);
  }
 }
 if (emitDir) {
  mkdirSync(emitDir, { recursive: true });
  // the directory holds exactly the currently admitted rules: one that stopped scoring is retired
  for (const f of readdirSync(emitDir)) if (f.endsWith(".md") && !emitted.has(f)) rmSync(join(emitDir, f));
  for (const [name, content] of emitted) writeFileSync(join(emitDir, name), scrubRule(content));
  console.log(`emitted ${emitted.size} rule file(s) to ${emitDir}`);
 }
 const pct = (a: number, b: number) => (b === 0 ? "-" : `${((100 * a) / b).toFixed(0)}%`);
 if (argv.includes("--detail") || argv.includes("--fired")) console.log(detail.join("\n"));
 console.log(`\nkind        fires helpful wrong neutral saved  chars`);
 for (const [k, t] of Object.entries(kinds).sort()) console.log(`${k.padEnd(11)} ${String(t.fires).padStart(5)} ${String(t.helpful).padStart(7)} ${String(t.wrong).padStart(5)} ${String(t.neutral).padStart(7)} ${String(t.saved).padStart(5)} ${String(t.chars).padStart(6)}`);
 const admitted = admitting ? ` admitted=${admission.admitted}/${admission.offered} scored=test-half` : "";
 console.log(
  `\nEVAL ${footer}, ${pools} pools ≥4 sessions, train share ${share}:${admitted} candidates=${candidates} fires=${total.fires} helpful=${total.helpful} (${pct(total.helpful, total.fires)}) wrong=${total.wrong} (${pct(total.wrong, total.fires)}) saved=${total.saved} net=${total.saved - total.wrong} chars=${total.chars} coverage=${covered}/${errors} (${pct(covered, errors)}) mine=${(mineMs / 1000).toFixed(1)}s load=${(loadedIn / 1000).toFixed(1)}s`,
 );
}

if (argv.includes("--eval")) backtest();
else dryRun();
