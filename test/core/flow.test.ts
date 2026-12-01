import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkFlowInventory, factBlock, inspectFlow, instantiateFlow, matcherHits, parseFlow, stepActHits } from "../../src/core/index.ts";

const GATE = readFileSync(join(import.meta.dir, "..", "..", "conformance", "flows", "pr-gate.md"), "utf8");

/** Minimal flow: census sets `x`; x=a → done, x=b → user. */
const tiny = (steps: string, facts = "x: a | b"): string =>
  `---\nflow: 1\nstart: prompt go\n---\n## facts\nfrom: command~^tool\\b\n${facts}\n\n${steps}`;
const BASE = `## census\nwhen: x=?\nact: command~^tool census\nsets: x\nRun census.\n\n## ok\nwhen: x=a\nterminal: done\nDone.\n\n## ask\nwhen: x=b\nterminal: user\nAsk.\n`;

const errorsOf = (src: string) => {
  const r = inspectFlow(src, "f.md", "user");
  if ("message" in r) throw new Error(r.message);
  return r.check.errors.map((e) => e.code);
};

describe("flow check (SPEC §13.7)", () => {
  test("the Gatekeeper gate flow checks clean over its whole reachable space", () => {
    const r = inspectFlow(GATE, "pr-gate.md", "pack");
    if ("message" in r) throw new Error(r.message);
    expect(r.check.space).toBe(17_280);
    expect(r.check.reachable).toBe(1_434);
    expect(r.check.errors).toEqual([]);
  });

  test("removing red-check exposes the unclassified red-check gap as deadlock, dead end and invariant violations", () => {
    const cut = GATE.replace(/## red-check[\s\S]*?(?=## fail)/, "");
    expect(errorsOf(cut)).toEqual(["E2", "E4", "E5", "E5", "E5"]);
    const loaded = parseFlow(cut, "pr-gate.md", "pack");
    expect("message" in loaded && loaded.message).toMatch(/check failed: E2 deadlock .*ci=red .*blocker=none/);
  });

  test("E2: a reachable state no guard covers", () => {
    expect(errorsOf(tiny(BASE.replace(/## ask[\s\S]*/, "")))).toContain("E2");
  });

  test("E3: a step shadowed by an earlier one is never current", () => {
    expect(errorsOf(tiny(`${BASE}\n## late\nwhen: x=a\nterminal: done\nNever.\n`))).toEqual(["E3"]);
  });

  test("E4: a loop with no act path to a terminal step, even when a free fact could escape it", () => {
    const loop = `## census\nwhen: x=?|a\nact: command~^tool census\nsets: x\nRun.\n\n## ask\nwhen: x=b\nterminal: user\nAsk.\n\n## out\nwhen: esc=yes\nterminal: user\nEsc.\n`;
    // x=a loops to census forever unless census happens to emit b; the act still reaches `ask`, so no E4
    expect(errorsOf(tiny(loop, "x: a | b\nesc: yes"))).not.toContain("E4");
    const trap = `## census\nwhen: x=?\nact: command~^tool census\nsets: x\nRun.\n\n## spin\nwhen: x=a, esc!=yes\nact: command~^tool spin\nsets: y\nSpin.\n\n## ask\nwhen: x=b\nterminal: user\nAsk.\n\n## out\nwhen: esc=yes\nterminal: user\nEsc.\n`;
    expect(errorsOf(tiny(trap, "x: a | b\ny: c\nesc: yes"))).toContain("E4");
  });

  test("E5: a never line names a state its step can be current in", () => {
    expect(errorsOf(tiny(`${BASE}\n## never\nok when x=a\n`))).toEqual(["E5"]);
    expect(errorsOf(tiny(`${BASE}\n## never\nok when x=b\n`))).toEqual([]);
  });

  test("warnings: no user terminal, unread fact", () => {
    const r = inspectFlow(tiny(BASE.replace("terminal: user", "terminal: done"), "x: a | b\nz: q"), "f.md", "user");
    if ("message" in r) throw new Error(r.message);
    expect(r.flow.warnings).toEqual([expect.stringMatching(/no user terminal/), expect.stringMatching(/"z" is read by no guard/)]);
  });
});

describe("flow load rules (SPEC §13.3)", () => {
  const msg = (src: string) => {
    const r = parseFlow(src, "f.md", "user");
    return "message" in r ? r.message : "";
  };
  test.each([
    ["guardless step", BASE.replace("when: x=b\n", ""), /when: is required/],
    ["undeclared fact", BASE.replace("when: x=b", "when: nope=b"), /undeclared fact "nope"/],
    ["undeclared value", BASE.replace("when: x=b", "when: x=c"), /"x=c" is not declared/],
    ["terminal with act", BASE.replace("terminal: done\n", "terminal: done\nact: command~x\n"), /terminal step has no act/],
    ["non-terminal without sets", BASE.replace("sets: x\n", ""), /needs act: and sets:/],
    ["unscoped child", BASE.replace("terminal: user", "run: other"), /run: needs an exact <scope>\/<id> identity/],
    ["empty body", BASE.replace("Ask.\n", ""), /missing instruction body/],
  ])("%s is a load error", (_name, steps, re) => {
    expect(msg(tiny(steps))).toMatch(re);
  });

  test("a compiled provenance footer after the final ## never section is metadata, not a never line", () => {
    const src = tiny(`${BASE}\n## never\nask when x=a\n<!-- reflex: compiled skill=gate sha256=${"0".repeat(64)} -->\n`);
    const r = parseFlow(src, "f.md", "user");
    expect("message" in r ? r.message : null).toBeNull();
    if (!("message" in r)) expect(r.never.map((n) => n.step)).toEqual(["ask"]);
  });

  test("facts: `?` is reserved, from: is required, the state-space cap holds", () => {
    expect(msg(tiny(BASE, "x: a | ?"))).toMatch(/reserved/);
    expect(msg(tiny(BASE).replace("from: command~^tool\\b\n", ""))).toMatch(/needs a from:/);
    const wide = Array.from({ length: 9 }, (_, i) => `f${i}: a | b | c`).join("\n");
    expect(msg(tiny(BASE, `x: a | b\n${wide}`))).toMatch(/state space .* exceeds 262144/);
  });
});

describe("factBlock (SPEC §13.4 rule 3)", () => {
  test("only the trailing contiguous FACT lines count", () => {
    expect(factBlock("body\nFACT ci=green\nmore\nFACT pr=open\nFACT ci=red\n\n")).toEqual({ facts: { pr: "open", ci: "red" } });
    expect(factBlock("PR body quotes:\nFACT ci=green\nend of body")).toBeUndefined();
  });
  test("a repeated name voids the block", () => {
    expect(factBlock("FACT ci=green\nFACT ci=red")).toEqual({ invalid: 'fact "ci" repeated' });
  });
  test("omp's [took] trailer below the block is skipped", () => {
    expect(factBlock("census\nFACT round=census\nFACT @seq=7\n\n[took 1.23s]\n")).toEqual({ facts: { round: "census" }, seq: 7 });
    expect(factBlock("FACT ci=green\n[took 850ms]")).toEqual({ facts: { ci: "green" } });
  });
  test("a [took] trailer inside the block still breaks it", () => {
    expect(factBlock("FACT pr=open\n[took 1.23s]\nFACT ci=red\n[took 0.5s]")).toEqual({ facts: { ci: "red" } });
    expect(factBlock("FACT ci=green\n[took 1.23s] extra")).toBeUndefined();
  });
  test("an invalid @seq still refuses behind a [took] trailer", () => {
    expect(factBlock("FACT ci=green\nFACT @seq=01\n[took 1.23s]")).toEqual({ invalid: "bad @seq" });
  });
});

describe("shared: producer declaration (SPEC §13.2)", () => {
  const withFacts = (lines: string) => GATE.replace(/^from: .*$/m, (from) => `${from}\n${lines}`);
  test("parses as a tool matcher, not a fact", () => {
    const flow = parseFlow(withFacts("shared: command~/gatekeeper/bin/gate census\\b"), "f.md", "user");
    if ("message" in flow) throw new Error(flow.message);
    expect(flow.shared).toEqual(expect.objectContaining({ field: "command" }));
    expect(flow.facts.map((f) => f.name)).not.toContain("shared");
  });
  test("a duplicate or malformed declaration is a load error", () => {
    const dup = parseFlow(withFacts("shared: command~a\nshared: command~b"), "f.md", "user");
    expect(dup).toMatchObject({ message: "flow: duplicate shared:" });
    const bad = parseFlow(withFacts("shared: verdict~a"), "f.md", "user");
    expect("message" in bad && bad.message.startsWith("flow: shared: ")).toBe(true);
  });
});

describe("ok: act-success facts (SPEC §13)", () => {
  const okTiny = (steps: string, facts = "x: a | b", head = "from: command~^tool\\b\n") =>
    `---\nflow: 1\nstart: prompt go\n---\n## facts\n${head}${facts}\n\n${steps}`;
  const msg = (src: string) => {
    const r = parseFlow(src, "f.md", "user");
    return "message" in r ? r.message : "";
  };
  const load = (src: string) => {
    const r = inspectFlow(src, "f.md", "user");
    if ("message" in r) throw new Error(r.message);
    return r;
  };
  const steps = (extra: string) =>
    `## s\nwhen: x=?\nact: command~^t\n${extra}Run.\n\n## d\nwhen: x=a\nterminal: done\nD.`;

  test("sets: and ok: on one step is a load error; so is neither; a terminal takes no ok:", () => {
    expect(msg(okTiny(steps("sets: x\nok: => x=a\n")))).toMatch(/step s: use sets: or ok:, not both/);
    expect(msg(okTiny(steps("")))).toMatch(/step s: a non-terminal step needs act: and sets: or ok:/);
    expect(msg(okTiny(`## s\nwhen: x=?\nterminal: done\nok: => x=a\nD.`))).toMatch(/step s: a terminal step has no act:, sets: or ok:/);
  });

  test("ok: line syntax errors carry the contract messages", () => {
    expect(msg(okTiny(steps("ok: command~t\n")))).toMatch(/step s: ok: needs "=>"/);
    expect(msg(okTiny(steps("ok: command~t =>\n")))).toMatch(/step s: ok assigns nothing/);
    expect(msg(okTiny(steps("ok: ^t => x=a\n")))).toMatch(/step s: ok condition needs a tool~, command~, path~ or text~ prefix/);
    expect(msg(okTiny(steps("ok: verdict~t => x=a\n")))).toMatch(/step s: ok condition needs a tool~, command~, path~ or text~ prefix/);
    expect(msg(okTiny(steps("ok: command~[ => x=a\n")))).toMatch(/step s: ok: invalid match regex/);
    expect(msg(okTiny(steps("ok: => x\n")))).toMatch(/step s: malformed ok assignment "x"/);
    expect(msg(okTiny(steps("ok: => x=c\n")))).toMatch(/step s: ok assigns undeclared "x=c"/);
    expect(msg(okTiny(steps("ok: => x=a, x=b\n")))).toMatch(/step s: ok repeats a fact/);
  });

  test("from: is required only when a step uses sets:; shared: always needs it", () => {
    const r = load(okTiny(steps("ok: => x=a\n"), "x: a | b", ""));
    expect(r.flow.from).toBeUndefined();
    expect(msg(okTiny(steps("sets: x\n"), "x: a | b", ""))).toMatch(/## facts needs a from: tool matcher/);
    expect(msg(okTiny(steps("ok: => x=a\n"), "x: a | b", "shared: command~^t\n"))).toBe("flow: shared: needs from:");
  });

  test("free excludes ok-assigned facts", () => {
    const r = load(okTiny(steps("ok: => x=a, y=c\n"), "x: a | b\ny: c | d\nz: q"));
    expect(r.flow.free).toEqual(["z"]);
    expect(r.flow.steps.map((s) => s.ok.length)).toEqual([1, 0]);
  });

  test("ok transitions are act edges: an ok-only-reachable step checks clean", () => {
    const chain = `## open\nwhen: x=?\nact: command~^t\nok: => x=a\nRead.\n\n## mid\nwhen: x=a\nact: command~^t\nok: text~go => x=b\nGo.\n\n## fin\nwhen: x=b\nterminal: user\nFin.`;
    const { check } = load(okTiny(chain));
    expect(check.errors).toEqual([]);
    expect(check.perStep.fin).toBeGreaterThan(0);
  });
});

describe("flow check transition limit (SPEC §13.7)", () => {
  // Every transition edge counts toward the 4,194,304 ceiling, not only act edges. Only the all-? start
  // state has an act step (3 act edges, checked while the total is tiny); every other reachable state is
  // a terminal `user` step whose ~60 free-fact edges are the only remaining transitions. Nothing after
  // the start state ever checks the counter, so the current code enumerates all ~15.7M edges and reports
  // no error, while an all-edge check must stop at the ceiling with E1.
  const values = Array.from({ length: 15 }, (_, i) => `v${i + 1}`).join(" | ");
  const wide = `---\nflow: 1\nstart: prompt go\n---\n## facts\nfrom: command~^tool\\b\nx: a | b | c\n${[1, 2, 3, 4].map((i) => `f${i}: ${values}`).join("\n")}\n\n` +
    "## census\nwhen: x=?, f1=?, f2=?, f3=?, f4=?\nact: command~^tool census\nsets: x\nRun census.\n\n## rest\nwhen: x=?|a|b|c\nterminal: user\nAsk.\n";

  test("free-fact edges count toward the limit: a flow whose act edges alone fit is reported too large (E1)", () => {
    const r = inspectFlow(wide, "wide.md", "user");
    if ("message" in r) throw new Error(r.message);
    expect(r.check.space).toBe(262_144);
    expect(r.check.errors.map((e) => e.code)).toEqual(["E1"]);
    expect(r.check.errors[0]!.message).toMatch(/more than 4194304 transitions/);
    // the check stops at the ceiling (one state's edges may overshoot), it does not enumerate everything
    expect(r.check.transitions).toBeLessThanOrEqual(4_194_304 + 64);
  }, 120_000);
});

describe("when: sub lightweight flows (R5)", () => {
  test("accepts start: tool/result with terminal: done and suppresses 'no user terminal' warning", () => {
    const src = `---\nflow: 1\nstart: tool tool~^edit$\nwhen: sub\nttl: 2t\n---\n## facts\nx: ok | bad\n\n## check\nwhen: x=?|bad\nact: command~^pytest\nok: => x=ok\nfail: text~FAIL => x=bad\nRun pytest.\n\n## fin\nwhen: x=ok\nterminal: done\nDone.\n`;
    const r = inspectFlow(src, "sub.md", "pack");
    if ("message" in r) throw new Error(r.message);
    expect(r.check.errors).toEqual([]);
    expect(r.flow.warnings).toEqual([]);
  });

  test("retains unread-fact warning on when: sub flows", () => {
    const src = `---\nflow: 1\nstart: result tool~^bash$,text~FAIL\nwhen: sub\n---\n## facts\nx: ok\nz: q\n## check\nwhen: x=?\nact: command~^pytest\nok: => x=ok\nRun pytest.\n## fin\nwhen: x=ok\nterminal: done\nDone.\n`;
    const r = inspectFlow(src, "sub.md", "pack");
    if ("message" in r) throw new Error(r.message);
    expect(r.flow.warnings).toEqual([expect.stringMatching(/"z" is read by no guard/)]);
  });

  test.each([
    ["start: parent", `---\nflow: 1\nstart: parent\nwhen: sub\n---\n## facts\nx: ok\n## open\nwhen: x=?\nact: command~a\nok: => x=ok\nGo.\n## fin\nwhen: x=ok\nterminal: done\nDone.\n`, /cannot use start: parent/],
    ["start: prompt", `---\nflow: 1\nstart: prompt go\nwhen: sub\n---\n## facts\nx: ok\n## open\nwhen: x=?\nact: command~a\nok: => x=ok\nGo.\n## fin\nwhen: x=ok\nterminal: done\nDone.\n`, /must start on tool or result/],
    ["run: step", `---\nflow: 1\nstart: tool tool~^edit$\nwhen: sub\n---\n## facts\nx: ok\n## sub\nwhen: c=?, x=?\nrun: user/c\nCall.\n## fin\nwhen: c=done|wait|user, x=?|ok\nterminal: done\nDone.\n`, /cannot use run:/],
    ["terminal: wait", `---\nflow: 1\nstart: tool tool~^edit$\nwhen: sub\n---\n## facts\nx: ok\n## open\nwhen: x=?\nact: command~a\nok: => x=ok\nGo.\n## fin\nwhen: x=ok\nterminal: wait\nWait.\n`, /only support terminal: done/],
    ["terminal: user", `---\nflow: 1\nstart: tool tool~^edit$\nwhen: sub\n---\n## facts\nx: ok\n## open\nwhen: x=?\nact: command~a\nok: => x=ok\nGo.\n## fin\nwhen: x=ok\nterminal: user\nUser.\n`, /only support terminal: done/],
    ["when: failed", `---\nflow: 1\nstart: result tool~^bash$\nwhen: failed\n---\n## facts\nx: ok\n## open\nwhen: x=?\nact: command~a\nok: => x=ok\nGo.\n## fin\nwhen: x=ok\nterminal: done\nDone.\n`, /when: failed does not apply to flows/],
    ["when: flow:", `---\nflow: 1\nstart: tool tool~^edit$\nwhen: flow:pack/other\n---\n## facts\nx: ok\n## open\nwhen: x=?\nact: command~a\nok: => x=ok\nGo.\n## fin\nwhen: x=ok\nterminal: done\nDone.\n`, /when: flow does not apply to flows/],
  ])("rejects %s", (_name, src, re) => {
    const r = parseFlow(src, "f.md", "user");
    expect("message" in r ? r.message : "").toMatch(re);
  });
});

describe("flow comma-AND with {m,n}, {m,}, [a,b], and repeated command~ conditions", () => {
  test("start:, from:, shared:, read:, act:, ok:, and fail: preserve quantifiers and repeated command~ chains", () => {
    const src = [
      "---",
      "flow: 1",
      "start: tool tool~^(?:edit|write)$,path~^src/[a-z]{2,4}\\.ts$",
      "---",
      "## facts",
      "from: tool~^bash$,command~^gate [a,b]{2,}",
      "shared: tool~^bash$,command~^gate read [a-z]{2,}",
      "x: ok | bad",
      "y: done",
      "",
      "## census",
      "when: x=?",
      "read: tool~^bash$,command~^gate read [a-z]{2,}",
      "sets: x",
      "Read.",
      "",
      "## work",
      "when: x=ok, y=?",
      "act: command~\\b(?:npm|pnpm) (?:i|test){1,2}\\b,tool~^bash$",
      "ok: command~\\bnpm test{1,2}\\b, command~\\bgit commit{1,2}\\b => y=done",
      "fail: command~\\bnpm test{1,2}\\b, text~^err{1,2}$ => x=bad",
      "Work.",
      "",
      "## fin_bad",
      "when: x=bad",
      "terminal: done",
      "Bad.",
      "",
      "## fin",
      "when: y=done",
      "terminal: done",
      "Done.",
      "",
    ].join("\n");
    const r = inspectFlow(src, "q.md", "pack");
    if ("message" in r) throw new Error(r.message);
    expect(r.check.errors).toEqual([]);
    expect(r.flow.start.event).toBe("tool");
    if (r.flow.start.event === "tool") expect(r.flow.start.match.kind).toBe("and");
    expect(r.flow.from?.kind).toBe("and");
    expect(r.flow.shared?.kind).toBe("and");
    const census = r.flow.steps.find((s) => s.name === "census")!;
    expect(census.read).toBe(true);
    expect(census.act?.kind).toBe("and");
    const work = r.flow.steps.find((s) => s.name === "work")!;
    expect(work.act?.kind).toBe("and");
    expect(work.ok[0]?.when.map((w) => [w.field, w.source])).toEqual([
      ["command", "\\bnpm test{1,2}\\b"],
      ["command", "\\bgit commit{1,2}\\b"],
    ]);
    expect(work.fail[0]?.when.map((w) => [w.field, w.source])).toEqual([
      ["command", "\\bnpm test{1,2}\\b"],
      ["text", "^err{1,2}$"],
    ]);
  });
});

describe("Grammar v1.1 flows", () => {
  test("parses and evaluates cmd, path_glob:, args., and step unless: on act: and read:", () => {
    const src = [
      "---",
      "flow: 1",
      "start: tool tool~^edit$,path_glob:migrations/**/*.sql",
      "---",
      "## facts",
      "from: tool~^(?:bash|mcp__ci__run)$",
      "checked: yes",
      "pushed: yes",
      "",
      "## check",
      "when: checked=?",
      'read: cmd "git status"',
      'unless: cmd "git status --ignored"',
      "sets: checked",
      "Check status.",
      "",
      "## push",
      "when: checked=yes, pushed=?",
      'act: cmd "git push" | tool~^mcp__ci__run$,args.env.name~^staging$',
      'unless: cmd "git push --dry-run"',
      "sets: pushed",
      "Push changes.",
      "",
      "## done",
      "when: pushed=yes",
      "terminal: done",
      "Done.",
      "",
    ].join("\n");
    const r = inspectFlow(src, "f.md", "user");
    if ("message" in r) throw new Error(r.message);
    expect(r.check.errors).toEqual([]);
    const check = r.flow.steps.find((s) => s.name === "check")!;
    const push = r.flow.steps.find((s) => s.name === "push")!;
    expect(stepActHits(check, { tool: "bash", command: "git status" })).toBe(true);
    expect(stepActHits(check, { tool: "bash", command: "git status --ignored" })).toBe(false);
    expect(stepActHits(push, { tool: "bash", command: "git push --dry-run" })).toBe(false);
    expect(stepActHits(push, { tool: "bash", command: "git push --dry-run && git push origin main" })).toBe(true);
    expect(stepActHits(push, { tool: "mcp__ci__run" }, { args: { env: { name: "staging" } } })).toBe(true);
  });

  test("rejects unless: on terminal/run, duplicate unless:, llm: in unless:, and ReDoS in flow matchers", () => {
    const err = (src: string) => {
      const r = parseFlow(src, "f.md", "user");
      expect("message" in r).toBe(true);
      return "message" in r ? r.message : "";
    };
    const termUnless = tiny(
      '## c\nwhen: x=?\nact: cmd "git status"\nok: => x=a\nC.\n\n## done\nwhen: x=a\nterminal: done\nunless: cmd "git status"\nDone.\n',
    );
    expect(err(termUnless)).toContain("unless");

    const dupUnless = tiny(
      '## c\nwhen: x=?\nact: cmd "git status"\nunless: cmd "git status -s"\nunless: cmd "git status --short"\nok: => x=a\nC.\n\n## done\nwhen: x=a\nterminal: done\nDone.\n',
    );
    expect(err(dupUnless)).toContain("duplicate unless:");

    const llmUnless = tiny(
      '## c\nwhen: x=?\nact: cmd "git status"\nunless: llm:"safe"\nok: => x=a\nC.\n\n## done\nwhen: x=a\nterminal: done\nDone.\n',
    );
    expect(err(llmUnless)).toContain("llm");

    const redosAct = tiny(
      '## c\nwhen: x=?\nact: command~^(a+)+$\nok: => x=a\nC.\n\n## done\nwhen: x=a\nterminal: done\nDone.\n',
    );
    expect(err(redosAct)).toContain("invalid match regex");
  });
});

describe("Parameterized flows (params: and run: scope/id(k=v))", () => {
  test("parses params:, quoted/unquoted-with-spaces runArgs, and instantiates single-pass {{key}}", () => {
    const childSrc = [
      "---",
      "flow: 1",
      "start: parent",
      "params: tool, target",
      "---",
      "## facts",
      "ok: yes",
      "## act",
      "when: ok=?",
      "act: tool~^{{tool}}$,command~^{{target}}$",
      'unless: cmd "{{target}} --help"',
      "ok: => ok=yes",
      "Run {{target}}.",
      "## done",
      "when: ok=yes",
      "terminal: done",
      "Done.",
    ].join("\n");
    const parentSrc = [
      "---",
      "flow: 1",
      "start: prompt text~^go$",
      "---",
      "## facts",
      "## call",
      "when: child=?",
      "run: user/child(tool=bash,target=pnpm test)",
      "Delegate.",
      "## done",
      "when: child=done",
      "terminal: done",
      "Done.",
    ].join("\n");

    const cRes = inspectFlow(childSrc, "child.md", "user", true);
    const pRes = inspectFlow(parentSrc, "parent.md", "user", true);
    if ("message" in cRes) throw new Error(cRes.message);
    if ("message" in pRes) throw new Error(pRes.message);
    expect(cRes.flow.params).toEqual(["tool", "target"]);
    expect(pRes.flow.steps[0]?.runArgs).toEqual({ tool: "bash", target: "pnpm test" });

    const reports = checkFlowInventory([cRes.flow, pRes.flow], ["user/parent"]);
    expect(reports.get("user/parent")?.errors).toEqual([]);

    const inst = instantiateFlow(cRes.flow, pRes.flow.steps[0]!.runArgs);
    if ("message" in inst) throw new Error(inst.message);
    expect(inst.hash).toBe(cRes.flow.hash);
    expect(inst.params).toBeUndefined();
    expect(stepActHits(inst.steps[0]!, { tool: "bash", command: "pnpm test" })).toBe(true);
    expect(stepActHits(inst.steps[0]!, { tool: "bash", command: "pnpm test --help" })).toBe(false);
    expect(inst.steps[0]!.body).toBe("Run pnpm test.");
  });

  test("single-pass substitution does not re-expand {{other}} inside argument values", () => {
    const childSrc = "---\nflow: 1\nstart: parent\nparams: a, b\n---\n## facts\nx: ok\n## s\nwhen: x=?\nact: cmd \"echo\"\nok: => x=ok\nVal {{a}} and {{b}}.\n## d\nwhen: x=ok\nterminal: done\nDone.\n";
    const cRes = inspectFlow(childSrc, "c.md", "user", true);
    if ("message" in cRes) throw new Error(cRes.message);
    const inst = instantiateFlow(cRes.flow, { a: "{{b}}", b: "SECOND" });
    if ("message" in inst) throw new Error(inst.message);
    expect(inst.steps[0]!.body).toBe("Val {{b}} and SECOND.");
  });

  test("supports {{param}} placeholders inside ## facts from: and shared: matchers", () => {
    const childSrc = [
      "---",
      "flow: 1",
      "start: parent",
      "params: field, pat",
      "---",
      "## facts",
      "from: tool~^mcp__x$, args.{{field}}~{{pat}}",
      "ok: yes",
      "## act",
      "when: ok=?",
      "act: tool~^mcp__x$, args.{{field}}~{{pat}}",
      "sets: ok",
      "Run.",
      "## done",
      "when: ok=yes",
      "terminal: done",
      "Done.",
    ].join("\n");
    const cRes = inspectFlow(childSrc, "c.md", "user", true);
    if ("message" in cRes) throw new Error(cRes.message);
    const inst = instantiateFlow(cRes.flow, { field: "target", pat: "^prod$" });
    if ("message" in inst) throw new Error(inst.message);
    expect(inst.from).toBeDefined();
    expect(matcherHits(inst.from!, { tool: "mcp__x" }, "command", { args: { target: "prod" } })).toBe(true);
    expect(matcherHits(inst.from!, { tool: "mcp__x" }, "command", { args: { target: "dev" } })).toBe(false);
  });

  test("rejects params: without start: parent, duplicate/unknown/missing params, and post-substitution errors", () => {
    const badStart = "---\nflow: 1\nstart: prompt text~go\nparams: cmd\n---\n## facts\nx: ok\n## s\nwhen: x=?\nact: cmd \"{{cmd}}\"\nok: => x=ok\nGo.\n## d\nwhen: x=ok\nterminal: done\nDone.\n";
    const errStart = parseFlow(badStart, "f.md", "user");
    expect("message" in errStart && errStart.message).toContain("requires start: parent");

    const badBodyLen = "---\nflow: 1\nstart: parent\nparams: txt\n---\n## facts\nx: ok\n## s\nwhen: x=?\nact: cmd \"t\"\nok: => x=ok\n{{txt}}\n## d\nwhen: x=ok\nterminal: done\nDone.\n";
    const cRes = inspectFlow(badBodyLen, "c.md", "user", true);
    if ("message" in cRes) throw new Error(cRes.message);
    const inst = instantiateFlow(cRes.flow, { txt: "x".repeat(401) });
    expect("message" in inst && inst.message).toContain("body longer than 400 chars");
  });
});
