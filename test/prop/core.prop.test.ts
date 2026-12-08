// Property tests P1–P6: parser totality, round trip, evaluate totality/precedence/budget, loader determinism.
import { afterEach, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { evaluate, loadReflexes, parseReflex, sha256 } from "../../src/core";
import {
  DEFAULT_CONFIG,
  DEFAULT_FIELD,
  type Fired,
  type Reflex,
  type ReflexError,
  type Signal,
  type WhenClause,
} from "../../src/types";
import {
  ACTIONS,
  EVENTS,
  FIELDS,
  forAll,
  genLegal,
  MATCHES_ABC,
  nastyText,
  RUNS,
  type Rng,
  SAFE_RE,
  shuffled,
  smallText,
  STATES,
} from "./gen";

const check = (cond: boolean, msg: string): void => {
  if (!cond) throw new Error(msg);
};

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  tmpDirs.length = 0;
});

/** Fresh temp root with a real `.reflex` directory; registered for afterEach cleanup. */
function projRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "reflex-prop-core-"));
  mkdirSync(join(root, ".reflex"), { recursive: true });
  tmpDirs.push(root);
  return root;
}

function homeDir(): string {
  const home = mkdtempSync(join(tmpdir(), "reflex-prop-home-"));
  tmpDirs.push(home);
  return home;
}

/** Structural signature of a Reflex — everything except path and hash (which are location/byte identity). */
function normMatcher(m: Reflex["match"]): string[] {
 switch (m.kind) {
  case "llm":
   return [m.kind, m.predicate, JSON.stringify(m.prefilter)];
  case "regex":
   return [m.field ?? "", m.source, m.regex.source, m.regex.flags];
  case "cmd":
   return [m.kind, m.pattern];
  case "glob":
   return [m.kind, m.pattern];
  case "args":
   return [m.kind, m.path.join("."), m.source];
  case "lines":
   return [m.kind, m.mode, String(m.min), m.field, m.source];
  case "and":
  case "or":
   return [m.kind, ...m.matchers.flatMap(normMatcher)];
 }
}

function normReflex(x: Reflex): string[] {
 if (x.match.kind === "llm") return [x.on, x.match.kind, x.match.predicate, JSON.stringify(x.match.prefilter), x.body];
 if (x.match.kind === "and") return [x.on, x.match.kind, ...x.match.matchers.flatMap(normMatcher), x.body];
 const when = x.when.map((w: WhenClause) =>
  w.kind === "has"
   ? `has:${w.file}`
   : w.kind === "remote"
     ? `re:/${w.regex.source}/${w.regex.flags}`
     : w.kind === "flow"
       ? `${w.negated ? "!" : ""}flow:${w.scope}/${w.id}${w.step ? `#${w.step}` : ""}`
       : w.kind,
 );
 return [
  x.on, x.do, x.state, x.once, x.body, x.id, x.scope,
  ...normMatcher(x.match), ...(x.unless ? normMatcher(x.unless) : []), ...when,
 ];
}

/** Builds a Reflex exactly as evaluate consumes it (synthetic identity; hash unused by evaluate). */
function mkReflex(opts: {
  on: (typeof EVENTS)[number];
  action: (typeof ACTIONS)[number];
  state: (typeof STATES)[number];
  field?: string;
  source: string;
  body: string;
}, i: number): Reflex {
  return {
    id: `r${i}`,
    path: `/nowhere/r${i}.md`,
    scope: "project",
    on: opts.on,
    match: { kind: "regex", field: opts.field, regex: new RegExp(opts.source, "i"), source: opts.source },
    do: opts.action,
    state: opts.state,
    when: [],
    once: "turn",
    body: opts.body,
    hash: `h${i}`,
  };
}

// ---- P1: parser totality ----

/** Applies one structural mutation to a valid file; every result must still parse totally. */
function mutate(r: Rng, content: string): string {
  const lines = content.split("\n");
  const close = lines.indexOf("---", 1);
  const fm = lines.slice(1, close);
  switch (r.int(0, 9)) {
    case 0: return lines.slice(1).join("\n"); // no opening fence
    case 1: return lines.filter((_, i) => i !== close).join("\n"); // no closing fence
    case 2: return `\uFEFF${content}`; // BOM only
    case 3: return content.replace(/\n/g, "\r\n"); // CRLF only
    case 4: return `\uFEFF${content.replace(/\n/g, "\r\n")}`; // BOM + CRLF
    case 5: { // random unknown/malformed key line inside frontmatter
      const mutated = [...fm];
      mutated.splice(r.int(0, Math.max(fm.length - 1, 0)), 0, `${smallText(r, 6)}: ${nastyText(r, 4)}`);
      return [lines[0], ...mutated, ...lines.slice(close)].join("\n");
    }
    case 6: { // duplicate a frontmatter line
      const dup = [...fm];
      if (dup.length) dup.splice(r.int(0, dup.length - 1), 0, dup[r.int(0, dup.length - 1)]!);
      return [lines[0], ...dup, ...lines.slice(close)].join("\n");
    }
    case 7: return [lines[0], ...shuffled(r, fm), ...lines.slice(close)].join("\n"); // reorder keys
    case 8: return `${content}${nastyText(r, 8)}`; // garbage appended (lands in body)
    default: { // replace one frontmatter line's value with garbage
      if (!fm.length) return content;
      const i = r.int(0, fm.length - 1);
      const colon = fm[i]!.indexOf(":");
      const replaced = [...fm];
      replaced[i] = `${fm[i]!.slice(0, colon < 0 ? fm[i]!.length : colon + 1)} ${nastyText(r, 6)}`;
      return [lines[0], ...replaced, ...lines.slice(close)].join("\n");
    }
  }
}

test("P1 parseReflex total: random strings and mutated valid files yield Reflex | ReflexError, never a throw", () => {
  forAll<{ path: string; raw: string }>(
    "P1-parse-total",
    (r) => ({
      path: r.pick(["a.md", "x.md", "weird name.md", "no-ext"]),
      raw: r.chance(0.45) ? nastyText(r) : r.chance(0.5) ? smallText(r, 40) : mutate(r, genLegal(r).content),
    }),
    (c) => {
      const out = parseReflex(c.raw, c.path, "project");
      check(typeof out === "object" && out !== null, `non-object result: ${String(out)}`);
      if ("message" in out) {
        check(typeof out.path === "string" && out.path === c.path, `ReflexError path wrong: ${JSON.stringify(out)}`);
        check(typeof out.message === "string" && out.message.length > 0, `ReflexError without message: ${JSON.stringify(out)}`);
        return;
      }
      check(out.id === basename(c.path).replace(/\.md$/, ""), `id "${out.id}" != stem of "${c.path}"`);
      check(out.hash === sha256(c.raw), "hash is not sha256 of the exact bytes");
      check(EVENTS.includes(out.on), `bad on: ${out.on}`);
      check(ACTIONS.includes(out.do), `bad do: ${out.do}`);
      check(STATES.includes(out.state), `bad state: ${out.state}`);
      check(out.once === "turn" || out.once === "session", `bad once: ${out.once}`);
      if (out.match.kind !== "regex") throw new Error("regex generator produced a predicate");
      check(out.match.regex instanceof RegExp && out.match.regex.flags === "i", "match regex is not case-insensitive");
      check(out.match.source.length > 0 && out.match.source.length <= 300, "regex source empty or over cap");
      check(Array.isArray(out.when), "when is not an array");
      check(typeof out.body === "string" && out.body === out.body.trim(), "body is not trimmed");
    },
  );
});

test("P1 CRLF and BOM variants of a valid file parse equal (ignoring hash)", () => {
  forAll(
    "P1-bom-crlf-equal",
    (r) => genLegal(r),
    (lr) => {
      const base = parseReflex(lr.content, "v.md", "project");
      const alt = parseReflex(`\uFEFF${lr.content.replace(/\n/g, "\r\n")}`, "v.md", "project");
      if ("message" in base) {
        // rejected input must be rejected identically after BOM/CRLF normalization
        check("message" in alt && alt.message === base.message, `variant outcome differs: ${base.message} vs ${"message" in alt ? alt.message : "parsed"}`);
        return;
      }
      check(!("message" in alt), `BOM+CRLF variant rejected: ${"message" in alt ? alt.message : ""}`);
      if ("message" in alt) return;
      check(normReflex(base).join("\u0000") === normReflex(alt).join("\u0000"), "BOM+CRLF variant parses differently");
      check(base.hash !== alt.hash, "hash must differ: identity is exact stored bytes");
    },
  );
});

// ---- P2: round trip ----

test("P2 legal frontmatter round-trips to identical values; result+block/ask rejected", () => {
  forAll(
    "P2-roundtrip",
    (r) => genLegal(r),
    (lr) => {
      const parsed = parseReflex(lr.content, "x.md", "project");
      if (lr.on === "result" && lr.do !== "inject") {
        check("message" in parsed && parsed.message.includes("unsupported on result"), `expected rejection for result+${lr.do}`);
        return;
      }
      if (lr.on === "stop" && lr.do === "block") {
        // mirror parser contract: a stop guard downgraded to once: turn must be rejected
        const downgraded = parseReflex(lr.content.replace("once: session", "once: turn"), "x.md", "project");
        check("message" in downgraded && downgraded.message.includes("requires once: session"), `expected stop+block+once:turn rejection, got ${JSON.stringify(downgraded)}`);
      }
      check(!("message" in parsed), `legal file rejected: ${"message" in parsed ? parsed.message : ""}\n${lr.content}`);
      if ("message" in parsed) return;
      const expected: Reflex = {
        id: "x",
        path: "x.md",
        scope: "project",
        on: lr.on,
        match: { kind: "regex", field: lr.field, regex: new RegExp(lr.source, "i"), source: lr.source },
        do: lr.do,
        state: lr.state,
        once: lr.once,
        when: lr.when.map((c) => (c.kind === "has" ? { kind: "has" as const, file: c.file } : { kind: "remote" as const, regex: new RegExp(c.source, "i") })),
        body: lr.body.trim(),
        hash: "",
      };
      const got = normReflex(parsed).join("\u0000");
      const want = normReflex(expected).join("\u0000");
      check(got === want, `round trip mismatch\nfile:\n${lr.content}\ngot:  ${got}\nwant: ${want}`);
    },
  );
});

// ---- P3: evaluate totality ----

function genFields(r: Rng): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const k of ["text", "command", "tool", "path", "content", "tool_calls", "error"]) {
    if (r.chance(0.55)) fields[k] = smallText(r, 20);
  }
  if (r.chance(0.1)) fields[r.pick(["text", "command", "content"])] = `x${"y".repeat(r.int(20_000, 25_000))}`;
  return fields;
}

test("P3 evaluate total: random reflex sets × signals (20k strings, missing fields) never throw and match the oracle", () => {
  forAll(
    "P3-evaluate-total",
    (r) => ({
      reflexes: Array.from({ length: r.int(0, 8) }, () => ({
        on: r.pick(EVENTS),
        action: r.pick(ACTIONS),
        state: r.pick(STATES),
        field: r.chance(0.5) ? r.pick(FIELDS) : undefined,
        source: r.pick(SAFE_RE),
        body: smallText(r, 20),
      })),
      event: r.pick(EVENTS),
      fields: genFields(r),
      budget: r.int(0, 2000),
    }),
    (c) => {
      const reflexes = c.reflexes.map((e, i) => mkReflex(e, i));
      const signal: Signal = { event: c.event, fields: c.fields };
      const verdict = evaluate(reflexes, signal, { ...DEFAULT_CONFIG, injectBudget: c.budget });
      const acted: Fired[] = [...verdict.inject, ...(verdict.block ? [verdict.block] : []), ...(verdict.ask ? [verdict.ask] : [])];
      for (const f of acted) {
        check(verdict.fired.includes(f), "acted-on reflex missing from fired");
        check(!f.shadow, `shadow reflex acted: ${f.reflex.id}`);
      }
      for (const f of verdict.inject) check(f.reflex.do === "inject", `non-inject in inject: ${f.reflex.do}`);
      if (verdict.block) check(verdict.ask === undefined, "ask set alongside block");
      // oracle: fire = same event, field present, regex over the first 20k chars of the value; an end-anchored
      // regex (SAFE_RE has no escaped or in-class `$`) never fires on a longer value, as `$` must see the real end
      const oracle = reflexes.filter((x) => {
        if (x.on !== signal.event) return false; // event gate first, exactly as the runtime does
        if (x.match.kind !== "regex") throw new Error("regex generator produced a predicate");
        const v = signal.fields[x.match.field ?? DEFAULT_FIELD[signal.event]];
        if (v === undefined || (v.length > 20_000 && x.match.source.includes("$"))) return false;
        return new RegExp(x.match.source, "i").test(v.slice(0, 20_000));
      });
      check(verdict.fired.length === oracle.length, `fired ${verdict.fired.length} != oracle ${oracle.length}`);
      check(verdict.fired.every((f, i) => f.reflex === oracle[i]), "fired set or input order differs from oracle");
    },
  );
});

// ---- P4: precedence ----

test("P4 precedence: first active block in input order wins (else first ask); inject cleared; shadow never acts", () => {
  forAll(
    "P4-precedence",
    (r) => ({
      event: r.pick(EVENTS),
      entries: Array.from({ length: r.int(1, 10) }, () => ({
        action: r.pick(ACTIONS),
        shadow: r.chance(0.3),
        on: r.pick(EVENTS), // !== event ⇒ must not match
        source: r.pick(MATCHES_ABC),
      })),
      budget: 1600,
    }),
    (c, r) => {
      const reflexes = c.entries.map((e, i) =>
        mkReflex({ on: e.on, action: e.action, state: e.shadow ? "shadow" : "active", source: e.source, body: smallText(r, 10) }, i),
      );
      const signal: Signal = { event: c.event, fields: { [DEFAULT_FIELD[c.event]]: "abc" } };
      const verdict = evaluate(reflexes, signal, { ...DEFAULT_CONFIG, injectBudget: c.budget });
      const matching = reflexes.filter((x) => x.on === c.event);
      check(verdict.fired.length === matching.length, `fired ${verdict.fired.length} != matching ${matching.length}`);
      const firstBlock = matching.find((x) => x.state === "active" && x.do === "block");
      const firstAsk = matching.find((x) => x.state === "active" && x.do === "ask");
      if (firstBlock) {
        check(verdict.block?.reflex === firstBlock, `block is not the first active block in input order (got ${verdict.block?.reflex.id}, want ${firstBlock.id})`);
        check(verdict.inject.length === 0 && verdict.ask === undefined, "block must clear inject and ask");
      } else if (firstAsk) {
        check(verdict.ask?.reflex === firstAsk, `ask is not the first active ask in input order (got ${verdict.ask?.reflex.id}, want ${firstAsk.id})`);
        check(verdict.inject.length === 0 && verdict.block === undefined, "ask must clear inject and block");
      } else {
        check(verdict.block === undefined && verdict.ask === undefined, "block/ask set with no active block/ask match");
      }
      for (const s of matching) {
        if (s.state !== "shadow") continue;
        check(verdict.block?.reflex !== s && verdict.ask?.reflex !== s, `shadow ${s.id} acted via block/ask`);
        check(!verdict.inject.some((f) => f.reflex === s), `shadow ${s.id} acted via inject`);
      }
    },
  );
});

// ---- P5: budget ----

test("P5 budget: total injected body chars never exceed injectBudget; selection stays in input order", () => {
  forAll(
    "P5-budget",
    (r) => ({
      bodies: Array.from({ length: r.int(0, 8) }, () => smallText(r, r.chance(0.2) ? 60 : 10)),
      source: r.pick(MATCHES_ABC),
      budget: r.int(0, 300),
    }),
    (c) => {
      const reflexes = c.bodies.map((body, i) =>
        mkReflex({ on: "prompt", action: "inject", state: "active", source: c.source, body }, i),
      );
      const verdict = evaluate(reflexes, { event: "prompt", fields: { text: "abc" } }, { ...DEFAULT_CONFIG, injectBudget: c.budget });
      const spent = verdict.inject.reduce((n, f) => n + f.reflex.body.length, 0);
      check(spent <= c.budget, `injected ${spent} chars > budget ${c.budget}`);
      let prev = -1;
      for (const f of verdict.inject) {
        const idx = reflexes.indexOf(f.reflex);
        check(idx > prev, `inject order ${f.reflex.id} violates input order`);
        prev = idx;
        check(f.reflex.do === "inject" && f.reflex.state === "active", "non-inject/non-active selected");
      }
    },
  );
});

// ---- P6: loader determinism ----

interface FileSet {
  files: { name: string; content: string }[];
  hasFiles: string[];
}

function genFileSet(r: Rng): FileSet {
  const names = shuffled(r, ["a", "b", "c", "d", "e"]).slice(0, r.int(0, 4));
  const files: { name: string; content: string }[] = [];
  const hasFiles: string[] = [];
  for (const nm of names) {
    if (r.chance(0.7)) {
      const lr = genLegal(r);
      for (const w of lr.when) if (w.kind === "has" && !hasFiles.includes(w.file)) hasFiles.push(w.file);
      files.push({ name: `${nm}.md`, content: lr.content });
    } else {
      files.push({ name: `${nm}.md`, content: nastyText(r, 10) });
    }
  }
  return { files, hasFiles };
}

function writeSet(dir: string, files: { name: string; content: string }[], reverse: boolean): void {
  if (!files.length) return;
  mkdirSync(dir, { recursive: true });
  for (const f of reverse ? [...files].reverse() : files) writeFileSync(join(dir, f.name), f.content);
}

function loadSig(x: Reflex): string {
  return normReflex(x).join("\u0000") + `\u0000${x.hash}`;
}

test("P6 loader determinism: shuffled creation order ⇒ identical reflex order, error set, untrusted set", () => {
  forAll<{ project: FileSet; learned: FileSet; user: FileSet; pack: { name: string } & FileSet; hasFiles: string[]; junkMd: boolean }>(
    "P6-loader-determinism",
    (r) => {
      const project = genFileSet(r);
      const learned = genFileSet(r);
      const user = genFileSet(r);
      const pack = genFileSet(r);
      return {
        project,
        learned,
        user,
        pack: { name: r.pick(["quality", "ops"]), files: pack.files, hasFiles: pack.hasFiles },
        hasFiles: [...new Set([...project.hasFiles, ...learned.hasFiles, ...user.hasFiles, ...pack.hasFiles])],
        junkMd: r.chance(0.3),
      };
    },
    (c) => {
      const loadOnce = (reverse: boolean) => {
        const root = projRoot();
        const home = homeDir();
        for (const f of c.hasFiles) writeFileSync(join(root, f), "");
        writeSet(join(root, ".reflex"), c.project.files, reverse);
        writeSet(join(root, ".reflex", "learned"), c.learned.files, reverse);
        writeSet(home, c.user.files, reverse);
        writeSet(join(home, "packs", c.pack.name), c.pack.files, reverse);
        writeFileSync(join(root, ".reflex", "notes.txt"), "junk"); // non-.md: must be ignored
        if (c.junkMd) mkdirSync(join(root, ".reflex", "zz.md")); // directory with .md name: unreadable, deterministic
        return loadReflexes({
          root,
          home,
          project: { key: "abc123def456", root, remote: "https://github.com/o/r.git" },
          learnedDir: join(root, ".reflex", "learned"),
          isTrusted: () => true, // trust gating is P7's property
        });
      };
      const a = loadOnce(false);
      const b = loadOnce(true);
      const errSig = (e: ReflexError) => `${basename(e.path)}::${e.message}`;
      check(
        JSON.stringify(a.reflexes.map(loadSig)) === JSON.stringify(b.reflexes.map(loadSig)),
        `reflex order differs by creation order:\nA: ${a.reflexes.map((x) => `${x.scope}/${x.id}`).join(", ")}\nB: ${b.reflexes.map((x) => `${x.scope}/${x.id}`).join(", ")}`,
      );
      check(
        JSON.stringify(a.errors.map(errSig).sort()) === JSON.stringify(b.errors.map(errSig).sort()),
        `error sets differ:\nA: ${JSON.stringify(a.errors.map(errSig).sort())}\nB: ${JSON.stringify(b.errors.map(errSig).sort())}`,
      );
      check(
        JSON.stringify(a.untrusted.map((u) => u.id).sort()) === JSON.stringify(b.untrusted.map((u) => u.id).sort()),
        "untrusted sets differ",
      );
    },
    Math.min(RUNS, 60),
  );
}, 60_000); // FS-heavy: 120+ temp-dir round trips; slow-disk runs must not read as property failures
