#!/usr/bin/env node
// reflex-report — read-only report over Reflex JSONL logs (<home>/log/*.jsonl).
// Zero deps, Node builtins only. Row shapes per src/types.ts LogRow; torn lines
// and legacy rows without a per-row session id are tolerated (session spans are
// then delimited by `session` rows).
//
// Usage: node scripts/reflex-report.mjs [--home <dir>] [--project <key>] [--since <ISO>] [--followup <regex>] [--json]
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    console.error(`reflex-report: ${name} requires a value`);
    process.exit(2);
  }
  return value;
};
if (args.includes("--help")) {
  console.log(`Usage: node scripts/reflex-report.mjs [--home <dir>] [--project <key>] [--log-dir <dir>] [--since <ISO>] [--followup <regex>] [--json]

--followup <regex>  Optional JavaScript regex source (case-sensitive, no /delimiters/).
                    Counts delivered stop blocks with a later matching tool command,
                    result text, or prompt text in the same session.
repeat/session     Sessions with multiple deliveries and deliveries beyond the first,
                    regardless of once configuration; not proof of a once violation.
                    Rendered as Ns/+M; JSON: repeatedDeliveries { sessions, extra }.
followup           Matching stop blocks / delivered stop blocks; disabled without
                    --followup (JSON: followupGiven is null).
Session attribution: missing ids use the sole explicit session id within a legacy
                    session span, when unique; ID-less legacy spans retain span keys.
                    Ambiguous ID-less rows are excluded from repeat/session and
                    cannot reliably link to explicit sessions. Identities are
                    scoped to each project log. Legacy span inference is best-effort;
                    current fired rows carry their writer id explicitly.`);
  process.exit(0);
}
const home = flag("--home") ?? process.env.REFLEX_HOME ?? join(homedir(), ".reflex");
const project = flag("--project");
const logDir = flag("--log-dir");
const asJson = args.includes("--json");
const sinceRaw = flag("--since");
const followupRaw = flag("--followup");
let followup = null;
if (followupRaw !== undefined) {
  try { followup = new RegExp(followupRaw); }
  catch (err) { console.error(`reflex-report: bad --followup regex (${err.message})`); process.exit(2); }
}
let since = null;
if (sinceRaw !== undefined) {
  since = Date.parse(sinceRaw);
  if (Number.isNaN(since)) { console.error(`reflex-report: bad --since (${sinceRaw}); use ISO 8601`); process.exit(2); }
}

const ROTATED_RE = /^(.+)\.(\d{13,}-\d{4,})\.jsonl$/;
const parseLogName = (name) => {
  if (!name || name.startsWith(".") || !name.endsWith(".jsonl") || name.length <= 6) return null;
  const m = ROTATED_RE.exec(name);
  if (!m) return { key: name.slice(0, -6), rotated: false, ts: 0, seq: 0 };
  const [tsStr, seqStr] = m[2].split("-");
  const ts = Number(tsStr);
  const seq = Number(seqStr);
  if (!Number.isSafeInteger(ts) || !Number.isSafeInteger(seq)) return null;
  return { key: m[1], rotated: true, ts, seq };
};
const compareSegments = (a, b) =>
  a.parsed.rotated !== b.parsed.rotated
    ? (a.parsed.rotated ? -1 : 1)
    : a.parsed.rotated && (a.parsed.ts !== b.parsed.ts || a.parsed.seq !== b.parsed.seq)
      ? (a.parsed.ts !== b.parsed.ts ? a.parsed.ts - b.parsed.ts : a.parsed.seq - b.parsed.seq)
      : (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

const isRegularFile = (file) => {
  try {
    const st = lstatSync(file);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
};

const dir = join(home, "log");
let streams = [];
if (logDir !== undefined && project !== undefined) {
  console.error("reflex-report: --log-dir and --project are mutually exclusive");
  process.exit(2);
}
if (logDir !== undefined) {
  // Recursive .jsonl scan: exported logs (e.g. one directory per seat) are not one Reflex home.
  const collect = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? collect(join(d, e.name)) : e.isFile() && e.name.endsWith(".jsonl") ? [join(d, e.name)] : []);
  if (!existsSync(logDir)) { console.error(`reflex-report: no such log directory (${logDir})`); process.exit(2); }
  const groups = new Map();
  for (const file of collect(logDir).sort()) {
    const name = basename(file);
    const parsed = parseLogName(name);
    if (!parsed) continue;
    const relDir = relative(logDir, dirname(file));
    const prefix = relDir === "" || relDir === "." ? `${parsed.key}.jsonl` : join(relDir, `${parsed.key}.jsonl`);
    const list = groups.get(prefix);
    const seg = { name, file, parsed };
    if (list) list.push(seg);
    else groups.set(prefix, [seg]);
  }
  streams = [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([prefix, segs]) => ({ prefix, files: segs.sort(compareSegments).map((s) => s.file) }));
} else if (project) {
  const targetKey = project.endsWith(".jsonl") ? project.slice(0, -6) : project;
  const segs = existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((e) => !e.isSymbolicLink() && isRegularFile(join(dir, e.name)))
        .map((e) => ({ name: e.name, parsed: parseLogName(e.name) }))
        .filter((s) => s.parsed && s.parsed.key === targetKey)
        .sort(compareSegments)
    : [];
  if (segs.length === 0) {
    console.error(`reflex-report: no log for project ${project} (${join(dir, `${targetKey}.jsonl`)})`);
    process.exit(2);
  }
  streams = [{ prefix: `${targetKey}.jsonl`, files: segs.map((s) => join(dir, s.name)) }];
} else if (existsSync(dir)) {
  const groups = new Map();
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    const file = join(dir, e.name);
    if (!isRegularFile(file)) continue;
    const parsed = parseLogName(e.name);
    if (!parsed) continue;
    const list = groups.get(parsed.key);
    const seg = { name: e.name, file, parsed };
    if (list) list.push(seg);
    else groups.set(parsed.key, [seg]);
  }
  streams = [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, segs]) => ({ prefix: `${key}.jsonl`, files: segs.sort(compareSegments).map((s) => s.file) }));
}

let runtime;
try { runtime = await import(new URL("../dist/reflex-report.js", import.meta.url).href); }
catch (err) {
  console.error(`reflex-report: cannot load built runtime scorer; run pnpm build (${err.message})`);
  process.exit(2);
}
const minSamples = runtime.loadConfig(home).outcomeMinSamples;
const outcomeRows = [];
const flowRows = []; // kept in file order: flow-run attribution follows row order within each log
let outcomeIncomplete = false;

const firstTok = (s) => String(s ?? "").trim().split(/\s+/)[0] ?? "";
const cmdOf = (r) => r.command ?? r.path ?? r.tool ?? "";

const stats = new Map();
const stat = (id, hash) => {
  const k = `${id}|${hash}`;
  let s = stats.get(k);
  if (!s) stats.set(k, s = {
    id, hash, matches: 0, delivered: 0, shadow: 0, ask: 0, overrides: 0, first: 0, last: 0,
    toolDeliv: 0, toolOk: 0, stopDeliv: 0, stopCont: 0, followupGiven: 0, dup: new Map(),
  });
  return s;
};
const see = (s, ts) => { if (!s.first || ts < s.first) s.first = ts; if (ts > s.last) s.last = ts; };

for (const stream of streams) {
  // Identity prefix: the logical project path relative to --log-dir (or `<projectKey>.jsonl`).
  // Recursive seats can share a key (seat-a/project.jsonl, seat-b/project.jsonl); only the
  // relative path keeps their span keys distinct while merging rotated segments within a seat.
  const prefix = stream.prefix;
  const rows = [];
  for (const file of stream.files) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        const r = JSON.parse(t);
        if (r && typeof r.ts === "number" && typeof r.kind === "string") rows.push(r);
        else outcomeIncomplete = true;
      } catch { outcomeIncomplete = true; /* activity still tolerates torn lines */ }
    }
  }
  // Keep the activity proxies tolerant, but never publish partial validated outcome evidence.
  for (const row of rows) {
    try {
      runtime.checkRow(row);
      outcomeRows.push(typeof row.session === "string" ? { ...row, session: `${prefix}\u0000${row.session}` } : row);
    } catch { outcomeIncomplete = true; }
  }
  // Runtime fired/override/session rows may lack ids that prompt/tool/result rows
  // carry. Infer an id only when the entire legacy span identifies one session.
  let span = 0;
  const identities = [new Set()];
  const spans = rows.map((r) => {
    if (r.kind === "session") { span++; identities.push(new Set()); }
    if (typeof r.session === "string" && r.session) identities[span].add(r.session);
    return span;
  });
  const sess = rows.map((r, i) => {
    const ids = identities[spans[i]];
    const id = typeof r.session === "string" && r.session
      ? r.session : ids.size === 1 ? ids.values().next().value : null;
    return id === null ? `${prefix}:span:${spans[i]}` : `${prefix}:id:${id}`;
  });
  const kept = rows.map((r, i) => ({ r, s: sess[i], index: i })).filter(({ r }) => since === null || r.ts >= since);
  for (const k of kept) if (k.r.kind === "flow") flowRows.push(k.r);

  for (let i = 0; i < kept.length; i++) {
    const { r, s, index } = kept[i];
    if (r.kind === "fired") {
      const st = stat(r.reflex, r.hash);
      st.matches++;
      see(st, r.ts);
      if (r.shadow) st.shadow++;
      if (r.delivered) {
        st.delivered++;
        // Keep legacy boundary groups, but do not merge unknown concurrent writers.
        if ((typeof r.session === "string" && r.session) || identities[spans[index]].size < 2)
          st.dup.set(s, (st.dup.get(s) ?? 0) + 1);
      }
      if (r.action === "ask") st.ask++;
      if (r.delivered && r.action === "block") {
        if (r.event === "tool") {
          st.toolDeliv++;
          // Find the same-session trigger in the full log, including pre-since context.
          let j = index - 1;
          while (j >= 0 && (rows[j].kind !== "tool" || sess[j] !== s)) j--;
          const blocked = j >= 0 ? firstTok(cmdOf(rows[j])) : "";
          let bad = false, seen = 0;
          for (let k = i + 1; k < kept.length && seen < 3; k++) {
            const t = kept[k];
            if (t.r.kind !== "tool" || t.s !== s) continue;
            seen++;
            if (blocked && firstTok(cmdOf(t.r)) === blocked) { bad = true; break; }
          }
          if (blocked && !bad) st.toolOk++;
        } else if (r.event === "stop") {
          st.stopDeliv++;
          let cont = false;
          let matched = false;
          for (let k = i + 1; k < kept.length; k++) {
            const t = kept[k];
            if (t.s !== s) continue;
            const kind = t.r.kind;
            if (!cont && (kind === "prompt" || kind === "tool")) cont = true;
            if (followup && !matched) {
              if (kind === "tool") matched = followup.test(String(t.r.command ?? ""));
              else if (kind === "result" || kind === "prompt") matched = followup.test(String(t.r.text ?? ""));
            }
            if (cont && (!followup || matched)) break;
          }
          if (cont) st.stopCont++;
          if (matched) st.followupGiven++;
        }
      }
    } else if (r.kind === "override") {
      const st = stat(r.reflex, r.hash);
      st.overrides++;
      see(st, r.ts);
    }
  }
}

const outcomes = outcomeIncomplete ? new Map() : runtime.outcomesByHash(outcomeRows, undefined, since ?? undefined);
const flows = runtime.flowRunStats(flowRows);

const reflexes = [...stats.values()].map((s) => {
  let sessions = 0, extra = 0;
  for (const n of s.dup.values()) if (n > 1) { sessions++; extra += n - 1; }
  return {
    id: s.id, hash: s.hash, matches: s.matches, delivered: s.delivered, shadow: s.shadow,
    ask: s.ask, overrides: s.overrides, firstTs: s.first || null, lastTs: s.last || null,
    toolBlocks: { delivered: s.toolDeliv, compliant: s.toolOk },
    stopBlocks: { delivered: s.stopDeliv, continued: s.stopCont },
    followupGiven: followup ? s.followupGiven : null,
    repeatedDeliveries: { sessions, extra },
    outcome: outcomeIncomplete ? null : {
      ...(outcomes.get(s.hash) ?? { treated: { n: 0, recovered: 0 }, control: { n: 0, recovered: 0 }, followedOk: 0, followedFail: 0 }),
      session_exposure: runtime.usageComparison(outcomes.get(s.hash), minSamples),
    },
  };
}).sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0) || a.id.localeCompare(b.id) || a.hash.localeCompare(b.hash));

if (asJson) {
  console.log(JSON.stringify({ home, since: sinceRaw ?? null, projects: streams.length, reflexes, flows }, null, 2));
} else {
  const iso = (ts) => (ts ? new Date(ts).toISOString().slice(0, 16).replace("T", " ") : "—");
  const frac = (a, b) => (b ? `${a}/${b}` : "—");
  const HEAD = ["reflex", "hash", "matches", "deliv", "shadow", "ask", "ovr", "first", "last", "tool-blk", "stop-cont", "followup", "repeat/session"];
  HEAD.push("treated mean USD", "control mean USD", "USD delta", "elapsed delta", "coverage treated/control");
  const lines = reflexes.map((r) => [
    r.id, r.hash.slice(0, 8), String(r.matches), String(r.delivered), String(r.shadow), String(r.ask), String(r.overrides),
    iso(r.firstTs), iso(r.lastTs), frac(r.toolBlocks.compliant, r.toolBlocks.delivered),
    frac(r.stopBlocks.continued, r.stopBlocks.delivered),
    r.followupGiven === null ? "—" : frac(r.followupGiven, r.stopBlocks.delivered),
    r.repeatedDeliveries.extra ? `${r.repeatedDeliveries.sessions}s/+${r.repeatedDeliveries.extra}` : "—",
    ...["treated_mean", "control_mean"].map((arm) => {
      const mean = r.outcome?.session_exposure.cost_usd[arm];
      return mean == null ? "unmeasured" : `$${mean.toFixed(4)} [${r.outcome.session_exposure.cost_usd[arm.replace("_mean", "_basis")]}]`;
    }),
    ...["cost_usd", "elapsed_ms"].map((metric) => {
      const delta = r.outcome?.session_exposure[metric].delta;
      return delta == null ? "unmeasured" : `${delta >= 0 ? "+" : "-"}${metric === "cost_usd" ? "$" : ""}${Math.abs(delta).toFixed(metric === "cost_usd" ? 4 : 0)}${metric === "elapsed_ms" ? "ms" : ` [${r.outcome.session_exposure.cost_usd.delta_basis}]`}`;
    }),
    r.outcome === null ? "unmeasured" : ["tokens_in", "tokens_out", "cost_usd", "elapsed_ms"]
      .map((metric) => `${metric}:${r.outcome.session_exposure[metric].treated_n}/${r.outcome.session_exposure[metric].control_n}`).join(" "),
  ]);
  const w = HEAD.map((h, c) => Math.max(h.length, ...lines.map((l) => l[c].length)));
  const row = (cells) => "| " + cells.map((c, i) => c.padEnd(w[i])).join(" | ") + " |";
  console.log(row(HEAD));
  console.log("|" + w.map((n) => "-".repeat(n + 2)).join("|") + "|");
  for (const l of lines) console.log(row(l));
  if (!lines.length) console.log(`_(no reflex rows under ${home})_`);
  console.log("\nrepeat/session: sessions with multiple deliveries / extra deliveries (Ns/+M), regardless of once configuration.");
  console.log("followup: delivered stop blocks with later matching tool command/result/prompt text in the same session; disabled without --followup.");
  console.log("Session exposure deltas (treated - control), not measured savings; per-rule exposures are not additive.");
  if (outcomeIncomplete) console.log("Outcome evidence unmeasured: an invalid log row made the pool incomplete.");
  console.log("");
  for (const line of runtime.flowRunReportLines(flows)) console.log(line);
  console.log("wait/user: runs whose last step row carries terminal wait/user or disposition Yield; logs without those fields report none.");
}
