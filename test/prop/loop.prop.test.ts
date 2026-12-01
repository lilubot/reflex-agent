// Property tests P7–P10: trust gate, learn output validity, stale-proposal safety, log round trip.
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadReflexes, parseReflex, sha256 } from "../../src/core";
import { applyProposal, autoApply, learn, loadTrust, openLog, trustHashes, isTrusted as trustAllows } from "../../src/loop";
import { DEFAULT_CONFIG, type LogRow, type Proposal, type Reflex } from "../../src/types";
import { ACTIONS, EVENTS, forAll, genLegal, nastyText, RUNS, type Rng, shuffled, smallText } from "./gen";

const check = (cond: boolean, msg: string): void => {
  if (!cond) throw new Error(msg);
};

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  tmpDirs.length = 0;
});

/** Fresh temp project root with a real `.reflex` directory (applyProposal requires one). */
function projRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "reflex-prop-loop-"));
  mkdirSync(join(root, ".reflex"), { recursive: true });
  tmpDirs.push(root);
  return root;
}

function homeDir(): string {
  const home = mkdtempSync(join(tmpdir(), "reflex-prop-home-"));
  tmpDirs.push(home);
  return home;
}

/** Parses fixture bytes from disk so proposals carry the real reviewed hash. */
function parseFixture(path: string): Reflex {
  const parsed = parseReflex(readFileSync(path, "utf8"), path, "project");
  if ("message" in parsed) throw new Error(`fixture does not parse: ${parsed.message}`);
  return parsed;
}

// ---- P7: trust gate ----

const USER_FILE = "---\non: prompt\nmatch: ^hi\ndo: inject\n---\nsay hi back\n";

test("P7 trust gate: untrusted project files never load (reported untrusted); user scope is exempt", () => {
  forAll<{ files: string[]; trusted: number[] }>(
    "P7-trust-gate",
    (r) => {
      const n = r.int(1, 5);
      // unique marker per file so identical generated bodies cannot share a hash
      const files = Array.from({ length: n }, (_, i) => `${genLegal(r).content}\n<!-- ${i} -->\n`);
      return { files, trusted: shuffled(r, files.map((_, i) => i)).slice(0, r.int(0, n)) };
    },
    (c) => {
      const root = projRoot();
      const home = homeDir();
      c.files.forEach((content, i) => writeFileSync(join(root, ".reflex", `f${i}.md`), content));
      writeFileSync(join(home, "user.md"), USER_FILE);
      trustHashes(home, c.trusted.map((i) => sha256(c.files[i]!)));
      const trust = loadTrust(home);
      const res = loadReflexes({
        root,
        home,
        project: { key: "abc123def456", root },
        isTrusted: (h) => trustAllows(trust, h),
      });
      const trustedHashes = new Set(c.trusted.map((i) => sha256(c.files[i]!))); // dynamic membership
      for (const rf of res.reflexes) {
        if (rf.scope === "project") check(trustedHashes.has(rf.hash), `untrusted project reflex loaded: ${rf.id} (${rf.hash})`);
      }
      check(res.reflexes.some((rf) => rf.scope === "user"), "user reflex missing — trust must not gate user scope");
      for (let i = 0; i < c.files.length; i++) {
        const hash = sha256(c.files[i]!);
        if (trustedHashes.has(hash)) continue;
        check(!res.reflexes.some((rf) => rf.hash === hash), `untrusted project file f${i} loaded`);
        const parsed = parseReflex(c.files[i]!, join(root, ".reflex", `f${i}.md`), "project");
        if ("message" in parsed) {
          // a file the parser rejects lands in errors — never silently dropped
          check(res.errors.some((e) => e.path.endsWith(`f${i}.md`)), `invalid project file f${i} produced no error`);
        } else {
          check(res.untrusted.some((u) => u.hash === hash), `untrusted project file f${i} not reported in untrusted`);
        }
      }
    },
    Math.min(RUNS, 50),
  );
}, 30_000); // FS-heavy: temp dirs + trust writes on real disk

// ---- P8: learn produces parseable proposals ----

/** Synthetic session log: noise around two learnable shapes (repeated error + fix, correction prompt). */
function genRows(r: Rng): LogRow[] {
  const rows: LogRow[] = [];
  let ts = 1_700_000_000_000;
  const noise = (): void => {
    switch (r.int(0, 3)) {
      case 0:
        rows.push({ ts: ts++, kind: "session", project: "abc123def456", active: r.int(0, 9), shadow: r.int(0, 9) });
        break;
      case 1:
        rows.push({ ts: ts++, kind: "prompt", text: r.chance(0.5) ? smallText(r, 30) : nastyText(r, 5) });
        break;
      case 2:
        rows.push({ ts: ts++, kind: "tool", tool: r.pick(["bash", "read", "edit"]), command: smallText(r, 15), ...(r.chance(0.5) ? { path: smallText(r, 10) } : {}) });
        break;
      default:
        rows.push({ ts: ts++, kind: "result", tool: r.pick(["bash", "read", "edit"]), error: r.bool(), text: smallText(r, 30) });
    }
  };
  for (let i = 0, n = r.int(0, 5); i < n; i++) noise();
  if (r.chance(0.7)) {
    // (a) same error signature twice, then a different command that succeeds — replayed in a
    // second writer session so admission (SPEC §10.1) sees cross-session evidence
    const tool = r.pick(["bash", "edit", "read"]);
    const bad = r.pick(["rm -rf node_modules", "npm install", "git push --force"]);
    const err = r.pick(["ENOENT: no such file 'src/old.ts'", "error TS2304: Cannot find name 'foo'", "command failed with exit code 127"]);
    const fix = r.pick(["pnpm install", "git push", "rm -rf dist"]);
    for (const session of ["property-errors", "property-errors-2"]) {
      rows.push({ ts: ts++, kind: "tool", tool, command: bad, call: "failure-1", session });
      rows.push({ ts: ts++, kind: "result", tool, error: true, text: err, call: "failure-1", session });
      rows.push({ ts: ts++, kind: "tool", tool, command: bad, call: "failure-2", session });
      rows.push({ ts: ts++, kind: "result", tool, error: true, text: err.replace(/\d/g, String(r.int(0, 9))), call: "failure-2", session }); // digit-varied, same signature
      rows.push({ ts: ts++, kind: "tool", tool, command: fix, call: "fix", session });
      rows.push({ ts: ts++, kind: "result", tool, error: false, text: "ok", call: "fix", session });
    }
  }
  for (let i = 0, n = r.int(0, 3); i < n; i++) noise();
  if (r.chance(0.6)) {
    // (b) correction-looking prompt right after a tool row
    rows.push({ ts: ts++, kind: "tool", tool: "bash", command: r.pick(["npm install", "git commit -m x", "rm -rf build"]) });
    rows.push({ ts: ts++, kind: "prompt", text: r.pick(["no, use pnpm", "don't do that", "never run rm -rf", "stop pushing to main", "always use uv", "use bun instead"]) });
  }
  for (let i = 0, n = r.int(0, 3); i < n; i++) noise();
  return rows;
}

test("P8 learn: every create proposal's content parses via parseReflex and is a shadow inject", () => {
  let resultProposals = 0;
  let correctionProposals = 0;
  forAll(
    "P8-learn-parses",
    (r) => ({ rows: genRows(r) }),
    (c) => {
      const proposals = learn(c.rows, { root: "C:/nowhere/proj", learnedDir: join("C:/nowhere/proj", ".reflex", "learned"), key: "property", existing: [] }); // learn joins paths only, no FS
      for (const p of proposals) {
        check(p.kind === "create", `learn proposed a non-create mutation: ${p.kind}`);
        if (p.kind !== "create") continue;
        const parsed = parseReflex(p.content, p.path, "project");
        check(!("message" in parsed), `learned content does not parse: ${"message" in parsed ? parsed.message : ""}\n---\n${p.content}`);
        if ("message" in parsed) continue;
        check(parsed.state === "shadow", `learned reflex not shadow: ${parsed.state}`);
        check(parsed.do === "inject", `learned reflex not inject: ${parsed.do}`);
        check(parsed.once === "session", `learned reflex is not session-limited: ${parsed.once}`);
        if (parsed.on === "result") resultProposals++;
        if (parsed.on === "tool") correctionProposals++;
      }
    },
  );
  check(resultProposals > 0, "learn produced zero result proposals across all cases — repeated-error property ran vacuous");
  check(correctionProposals > 0, "learn produced zero tool proposals across all cases — correction property ran vacuous");
});

// ---- P9: stale proposals never apply ----

test("P9 lifecycle: target changed after review ⇒ not applied, bytes unchanged, no trust granted", () => {
  let controls = 0;
  forAll<{ kind: "promote" | "demote" | "delete"; content: string; tamper: string }>(
    "P9-stale-proposal",
    (r) => {
      const kind = r.pick(["promote", "demote", "delete"] as const);
      const state = kind === "demote" ? "active" : "shadow"; // control apply must be a real transition
      const content = `---\non: tool\nmatch: command~^${r.pick(["npm", "git", "rm"])}\ndo: ${r.pick(["inject", "block", "ask"])}\nstate: ${state}\n---\n${smallText(r, 20) || "hint"}\n`;
      return { kind, content, tamper: `${content}\n<!-- edited after review ${smallText(r, 8) || "x"} -->\n` };
    },
    (c) => {
      const root = projRoot();
      const home = homeDir();
      const stalePath = join(root, ".reflex", "stale.md");
      const controlPath = join(root, ".reflex", "control.md");
      writeFileSync(stalePath, c.content);
      writeFileSync(controlPath, c.content);
      const controlProposal: Proposal = { kind: c.kind, path: controlPath, reason: "control", reflex: parseFixture(controlPath) };
      // control: the real apply API works on the reviewed bytes — proves stale skips are not vacuous passes
      const control = applyProposal(controlProposal, { root });
      check(control.status === "applied", `control should apply, got ${JSON.stringify(control)}`);
      controls++;
      const staleProposal: Proposal = { kind: c.kind, path: stalePath, reason: "stale", reflex: parseFixture(stalePath) };
      writeFileSync(stalePath, c.tamper); // the file changed AFTER review
      const outcome = applyProposal(staleProposal, { root });
      check(outcome.status === "skipped" && /changed since review|stale/.test(outcome.reason), `expected stale skip, got ${JSON.stringify(outcome)}`);
      const apps = autoApply([staleProposal], { ...DEFAULT_CONFIG, autonomy: "auto" }, root, home);
      check(apps.length === 1 && apps[0]!.outcome.status === "skipped" && apps[0]!.approved === false, `autoApply on stale: ${JSON.stringify(apps)}`);
      check(readFileSync(stalePath, "utf8") === c.tamper, "a skipped apply changed the file bytes");
      check(Object.keys(loadTrust(home).hashes).length === 0, "trust granted for a skipped (stale) apply");
    },
    Math.min(RUNS, 50),
  );
  check(controls > 0, "no control applications ran — stale property vacuous");
}, 30_000); // FS-heavy: two real applies per case (control + stale)

// ---- P10: log round trip ----

const JUNK_LINES = ["", "   ", "not json", "{", "[1,2]", '{"ts":1}', '{"ts":"x","kind":"prompt","text":"y"}', "null", "42", '{"kind":"prompt","text":"no ts"}'];

/** Mirrors the writer's contract: free-text fields capped at 300, undefined optionals omitted. */
function expectedRow(row: LogRow): LogRow {
  const cap = (s: string): string => (s.length > 300 ? s.slice(0, 300) : s);
  switch (row.kind) {
    case "prompt":
      return { ts: row.ts, kind: "prompt", text: cap(row.text) };
    case "result":
      return { ts: row.ts, kind: "result", tool: row.tool, error: row.error, text: cap(row.text) };
    case "tool": {
      const out: Record<string, unknown> = { ts: row.ts, kind: "tool", tool: row.tool };
      if (row.command !== undefined) out.command = cap(row.command);
      if (row.path !== undefined) out.path = cap(row.path);
      return out as LogRow;
    }
    case "fired":
      return { ...row, snippet: cap(row.snippet) };
    default:
      return row;
  }
}

function genLogRows(r: Rng): LogRow[] {
  const rows: LogRow[] = [];
  let ts = 1_700_000_000_000;
  const text = (): string => {
    if (r.chance(0.35)) {
      const n = r.chance(0.5) ? r.int(280, 600) : r.int(0, 100); // bias across the 300 cap
      let s = "";
      for (let i = 0; i < n; i++) s += r.pick(["a", "z", "0", " ", "日", "\n", "\t", "-", ".", "~"]);
      return s;
    }
    return r.chance(0.5) ? nastyText(r, 5) : smallText(r, 40);
  };
  for (let i = 0, n = r.int(1, 12); i < n; i++) {
    switch (r.int(0, 5)) {
      case 0:
        rows.push({ ts: ts++, kind: "session", project: "abc123def456", active: r.int(0, 40), shadow: r.int(0, 40) });
        break;
      case 1:
        rows.push({ ts: ts++, kind: "prompt", text: text() });
        break;
      case 2:
        rows.push({ ts: ts++, kind: "tool", tool: r.pick(["bash", "read", "edit"]), ...(r.chance(0.8) ? { command: text() } : {}), ...(r.chance(0.4) ? { path: text() } : {}) });
        break;
      case 3:
        rows.push({ ts: ts++, kind: "result", tool: r.pick(["bash", "read", "edit"]), error: r.bool(), text: text() });
        break;
      case 4: {
        const hash = sha256(String(i));
        rows.push({ ts: ts++, kind: "fired", reflex: hash, hash, event: r.pick(EVENTS), action: r.pick(ACTIONS), shadow: r.bool(), delivered: r.bool(), snippet: text() });
        break;
      }
      default: {
        const hash = sha256(`o${i}`);
        rows.push({ ts: ts++, kind: "override", reflex: hash, hash });
      }
    }
  }
  return rows;
}

test("P10 log round trip: arbitrary rows read back capped at 300; malformed lines skipped", () => {
  forAll<{ rows: LogRow[]; junk: string[] }>(
    "P10-log-roundtrip",
    (r) => ({ rows: genLogRows(r), junk: shuffled(r, JUNK_LINES).slice(0, r.int(0, 3)) }),
    (c) => {
      const home = homeDir();
      const log = openLog(home, "abc123def456");
      const expected: LogRow[] = [];
      let j = 0;
      for (const row of c.rows) {
        log.append(row);
        expected.push(expectedRow(row));
        if (c.junk.length && expected.length % 3 === 0) appendFileSync(log.path, `${c.junk[j++ % c.junk.length]!}\n`);
      }
      const back = log.read();
      check(back.length === expected.length, `read ${back.length} rows, expected ${expected.length} — malformed lines leaked through`);
      for (let i = 0; i < expected.length; i++) {
        const { truncated, ...fields } = back[i]!;
        expect(fields).toEqual(expected[i]!);
        const original = c.rows[i] as unknown as Record<string, unknown>;
        for (const key of ["text", "snippet", "command", "path", "call", "session"] as const) {
          const value = original[key];
          if (typeof value === "string" && value.length > 300) {
            expect(truncated?.[key]?.originalLength).toBe(value.length);
            expect(truncated?.[key]?.omittedChars).toBe(value.length - 300);
          } else expect(truncated?.[key]).toBeUndefined();
        }
      }
      for (const row of back) {
        for (const key of ["text", "snippet", "command", "path"]) {
          const v = (row as unknown as Record<string, unknown>)[key];
          check(v === undefined || typeof v !== "string" || v.length <= 300, `field ${key} exceeded the 300 cap`);
        }
      }
    },
    Math.min(RUNS, 60),
  );
}, 30_000); // FS-heavy: append + read per case on real disk
