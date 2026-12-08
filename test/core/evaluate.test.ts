import { describe, expect, test } from "bun:test";
import { eligible, evaluate, joinTail, regexMatches, whenMetadataHolds } from "../../src/core/evaluate.ts";
import { parseFlow } from "../../src/core/flow.ts";
import { parseReflex } from "../../src/core/parse.ts";
import { DEFAULT_CONFIG, type Reflex, type RegexMatcher } from "../../src/types.ts";

type Overrides = Omit<Partial<Reflex>, "match"> & { id: string; match?: Pick<RegexMatcher, "field" | "source"> };
const reflex = (over: Overrides): Reflex & { match: RegexMatcher } => {
  const { match, ...rest } = over;
  const source = match?.source ?? "npm";
  return {
    path: `/${over.id}.md`,
    scope: "project",
    on: "tool",
    match: { kind: "regex", field: match?.field, regex: new RegExp(source, "i"), source },
    do: "inject",
    state: "active",
    when: [],
    once: "turn",
    body: "use pnpm",
    hash: "h" + over.id,
    ...rest,
  };
};

const config = (injectBudget: number) => ({ ...DEFAULT_CONFIG, injectBudget });

describe("evaluate", () => {
  test("only reflexes for the signal's event run", () => {
    const r = reflex({ id: "a", on: "prompt" });
    const v = evaluate([r], { event: "tool", fields: { command: "npm i" } }, config(100));
    expect(v.fired).toEqual([]);
    expect(v.inject).toEqual([]);
  });

  test("default field per event; explicit field~ overrides", () => {
    const tool = reflex({ id: "t", match: { source: "^npm" } });
    expect(evaluate([tool], { event: "tool", fields: { command: "npm install", tool: "Bash" } }, config(100)).fired).toHaveLength(1);
    expect(evaluate([tool], { event: "tool", fields: { tool: "npm" } }, config(100)).fired).toHaveLength(0); // command undefined

    const prompt = reflex({ id: "p", on: "prompt", match: { source: "^hi" } });
    expect(evaluate([prompt], { event: "prompt", fields: { text: "Hi there" } }, config(100)).fired).toHaveLength(1);

    const result = reflex({ id: "r", on: "result", match: { source: "TS2304" } });
    expect(evaluate([result], { event: "result", fields: { tool: "tsc", text: "error TS2304" } }, config(100)).fired).toHaveLength(1);

    const stop = reflex({ id: "s", on: "stop", match: { source: "done" } });
    expect(evaluate([stop], { event: "stop", fields: { text: "all done" } }, config(100)).fired).toHaveLength(1);

    const byTool = reflex({ id: "bt", match: { field: "tool", source: "^bash$" } });
    expect(evaluate([byTool], { event: "tool", fields: { tool: "Bash", command: "ls" } }, config(100)).fired).toHaveLength(1);
  });

  test("an end anchor cannot match the artificial end of a capped field", () => {
    const exact = reflex({ id: "exact", match: { source: "^pnpm test[ \\w]*$" } });
    const prefix = reflex({ id: "prefix", match: { source: "^pnpm test\\b" } });
    const literals = reflex({ id: "literals", match: { source: "^\\$[$]" } });
    const prompt = reflex({ id: "prompt", on: "prompt", match: { source: "^review\\b" } });
    const hits = (command: string) => evaluate([exact, prefix, literals], { event: "tool", fields: { command } }, config(100)).fired.map(f => f.reflex.id);
    expect(hits("pnpm test suite")).toEqual(["exact", "prefix"]);
    expect(hits("pnpm test suite || true")).toEqual(["prefix"]);
    expect(hits(`pnpm test ${"x".repeat(19_990)} || true`)).toEqual(["prefix"]);
    expect(hits(`$$${"x".repeat(20_000)}`)).toEqual(["literals"]);
    expect(evaluate([prompt], { event: "prompt", fields: { text: `review ${"x".repeat(20_000)}` } }, config(100)).fired.map(f => f.reflex.id)).toEqual(["prompt"]);
  });

  test("shadow reflexes fire in log only, never act — even as block", () => {
    const r = reflex({ id: "sh", do: "block", state: "shadow" });
    const v = evaluate([r], { event: "tool", fields: { command: "npm i" } }, config(100));
    expect(v.fired).toHaveLength(1);
    expect(v.fired[0]?.shadow).toBe(true);
    expect(v.block).toBeUndefined();
    expect(v.inject).toEqual([]);
  });

  test("precedence: first block wins over ask and inject; ask wins over inject", () => {
    const inject = reflex({ id: "i1", body: "note" });
    const ask = reflex({ id: "a1", do: "ask" });
    const block1 = reflex({ id: "b1", do: "block", body: "nope" });
    const block2 = reflex({ id: "b2", do: "block", body: "also no" });
    const signal = { event: "tool" as const, fields: { command: "npm i" } };

    const v = evaluate([inject, ask, block1, block2], signal, config(100));
    expect(v.block?.reflex.id).toBe("b1");
    expect(v.ask).toBeUndefined();
    expect(v.inject).toEqual([]);
    expect(v.fired.map((f) => f.reflex.id)).toEqual(["i1", "a1", "b1", "b2"]);

    const askWins = evaluate([inject, ask], signal, config(100));
    expect(askWins.ask?.reflex.id).toBe("a1");
    expect(askWins.inject).toEqual([]);
    expect(askWins.fired.map((f) => f.reflex.id)).toEqual(["i1", "a1"]);
  });

  test("documented >=N tool_calls gate: fires on 5/12/100, not 0/4", () => {
    const r = reflex({
      id: "tc",
      on: "stop",
      do: "block",
      once: "session",
      match: { field: "tool_calls", source: "^(?:[5-9]|[1-9][0-9]+)$" },
    });
    for (const n of ["5", "12", "100"]) {
      expect(evaluate([r], { event: "stop", fields: { text: "done", tool_calls: n } }, config(100)).fired).toHaveLength(1);
    }
    for (const n of ["0", "4"]) {
      expect(evaluate([r], { event: "stop", fields: { text: "done", tool_calls: n } }, config(100)).fired).toHaveLength(0);
    }
  });

  test("inject budget skips oversized bodies and continues", () => {
    const a = reflex({ id: "a", body: "aaaa" }); // 4
    const b = reflex({ id: "b", body: "bbbbbbbbb" }); // 9 → would hit 13 > 10, skipped
    const c = reflex({ id: "c", body: "cc" }); // 2 → fits after skip
    const v = evaluate([a, b, c], { event: "tool", fields: { command: "npm i" } }, config(10));
    expect(v.inject.map((f) => f.reflex.body)).toEqual(["aaaa", "cc"]);
    expect(v.fired).toHaveLength(3);
  });

  test("huge input does not crash; matches beyond the 20k cap are invisible", () => {
    const tail = reflex({ id: "tail", match: { source: "ZZZ$" } });
    const far = "a".repeat(30_000) + "ZZZ"; // ZZZ lands past the cap
    expect(evaluate([tail], { event: "tool", fields: { command: far } }, config(100)).fired).toHaveLength(0);

    const near = "a".repeat(19_997) + "ZZZ"; // exactly 20k chars, ZZZ at the slice edge
    expect(evaluate([tail], { event: "tool", fields: { command: near } }, config(100)).fired).toHaveLength(1);

    const huge = "ZZZ" + "a".repeat(100_000); // unanchored match inside the cap, no crash
    const any = reflex({ id: "any", match: { source: "ZZZ" } });
    expect(evaluate([any], { event: "tool", fields: { command: huge } }, config(100)).fired).toHaveLength(1);
  });

  test("when: failed evaluates only on host-flagged error results, active or shadow", () => {
    const active = reflex({ id: "fail", on: "result", match: { field: "text", source: "(?:^|\\n)Error: ENV" }, when: [{ kind: "failed" }] });
    const shadow = reflex({ ...active, id: "fail-shadow", state: "shadow" });
    const plain = reflex({ id: "plain", on: "result", match: { field: "text", source: "(?:^|\\n)Error: ENV" } });
    const text = "check.cjs:1\nthrow Error('ENV')\n\nError: ENV\n    at x";
    const ok = evaluate([active, shadow, plain], { event: "result", fields: { tool: "bash", text } }, config(1000));
    expect(ok.fired.map((f) => f.reflex.id)).toEqual(["plain"]); // success quoting the error: gated rules stay silent
    const err = evaluate([active, shadow, plain], { event: "result", fields: { tool: "bash", text, error: "1" } }, config(1000));
    expect(err.fired.map((f) => f.reflex.id)).toEqual(["fail", "fail-shadow", "plain"]);
    expect(err.inject.map((f) => f.reflex.id)).toEqual(["fail", "plain"]);
  });
});

describe("joinTail", () => {
  test("keeps everything under the cap", () => {
    expect(joinTail(["a", "bb", "ccc"], 100)).toBe("a\nbb\nccc");
  });
  test("drops the oldest whole lines past the cap", () => {
    expect(joinTail(["aaaa", "bb", "ccc"], 6)).toBe("bb\nccc");
    expect(joinTail(["aaaa", "bb", "ccc"], 5)).toBe("ccc");
  });
  test("a single line longer than the cap keeps its tail", () => {
    expect(joinTail(["abcdef"], 3)).toBe("def");
  });
  test("empty input is empty", () => {
    expect(joinTail([], 10)).toBe("");
  });
});

describe("when: flow: signal-time gating", () => {
  test("project-scope rules still enforce flow: and !flow: against activeFlows", () => {
    const gated = reflex({
      id: "gated",
      scope: "project",
      when: [{ kind: "flow", scope: "pack", id: "ship", step: "open" }],
    });
    const negated = reflex({
      id: "neg",
      scope: "project",
      when: [{ kind: "flow", scope: "pack", id: "ship", negated: true }],
    });
    const sig = { event: "tool" as const, fields: { command: "npm i" } };
    expect(eligible(gated, sig)).toBe(false);
    expect(eligible(negated, sig)).toBe(true);
    expect(evaluate([gated, negated], sig, config(100), { activeFlows: [{ key: "pack/ship", step: "close" }] }).inject.map((f) => f.reflex.id)).toEqual([]);
    expect(evaluate([gated, negated], sig, config(100), { activeFlows: [{ key: "pack/ship", step: "open" }] }).inject.map((f) => f.reflex.id)).toEqual(["gated"]);
    // Concurrent roots sharing a child at different steps keep every step visible
    expect(evaluate([gated], sig, config(100), {
      activeFlows: [{ key: "pack/ship", step: "close" }, { key: "pack/ship", step: "open" }],
    }).inject.map((f) => f.reflex.id)).toEqual(["gated"]);
  });
});

describe("Grammar v1.1 evaluate: unless, cmd segments, path_glob paths, args", () => {
  const parse = (fm: string): Reflex => {
    const r = parseReflex(`---\n${fm}\n---\nBody.`, "/r.md", "project");
    if ("message" in r) throw new Error(r.message);
    return r;
  };

  test("cmd + unless: cmd evaluates per-segment so safe prefix cannot bypass unsafe segment", () => {
    const r = parse('on: tool\nmatch: tool~^bash$, cmd "git push"\nunless: cmd "git push --dry-run"\ndo: block');
    expect(regexMatches(r, { event: "tool", fields: { tool: "bash", command: "git push --dry-run" } })).toBe(false);
    expect(regexMatches(r, { event: "tool", fields: { tool: "bash", command: "git push --dry-run && git push origin main" } })).toBe(true);

    const mixed = parse('on: tool\nmatch: cmd "git push"\nunless: cmd "git push --dry-run" | command~--safe-flag\ndo: block');
    expect(regexMatches(mixed, { event: "tool", fields: { tool: "bash", command: "git push && echo --safe-flag" } })).toBe(true);
    expect(regexMatches(mixed, { event: "tool", fields: { tool: "bash", command: "git push --safe-flag && echo ok" } })).toBe(false);
    expect(regexMatches(mixed, { event: "tool", fields: { tool: "bash", command: 'git push --force ; echo "unclosed' } })).toBe(true);
  });

  test("cmd + unless: a heredoc closed by `)` on its own line is not re-lexed in the residual (#361)", () => {
    const r = parse('on: tool\nmatch: cmd "acme run"\nunless: cmd "gh pr merge"\ndo: block');
    const command =
      "gh issue close 6906 --comment \"$(cat <<'EOF'\nit's `acme run --project p --config c` (don't run it bare)\nEOF\n)\"";
    expect(regexMatches(r, { event: "tool", fields: { tool: "bash", command } })).toBe(false);
  });

  test("path_glob + unless: path_glob evaluates per-path when Signal.paths has multiple entries", () => {
    const r = parse("on: tool\nmatch: tool~^edit$, path_glob:src/**/*.ts\nunless: path_glob:**/*.test.ts\ndo: block");
    expect(regexMatches(r, { event: "tool", fields: { tool: "edit" }, paths: ["docs/a.md", "src/a.test.ts"] })).toBe(false);
    expect(regexMatches(r, { event: "tool", fields: { tool: "edit" }, paths: ["src/a.ts", "src/a.test.ts"] })).toBe(true);
  });

  test("command~ regex + unless: cmd isolates per shell segment and pairs (segment, path) on multi-paths", () => {
    for (const m of ["command~git\\s+push", "git\\s+push", "tool~^bash$, command~git\\s+push"]) {
      const r = parse(`on: tool\nmatch: ${m}\nunless: cmd "git push --dry-run"\ndo: block`);
      expect(regexMatches(r, { event: "tool", fields: { tool: "bash", command: "git push --dry-run && git push --force" } })).toBe(true);
      expect(regexMatches(r, { event: "tool", fields: { tool: "bash", command: "git push --dry-run && echo ok" } })).toBe(false);
      expect(regexMatches(r, { event: "tool", fields: { tool: "bash", command: 'bash -c "git push --dry-run"' } })).toBe(false);
      expect(regexMatches(r, { event: "tool", fields: { tool: "bash", command: 'bash -c "git push --dry-run && git push --force"' } })).toBe(true);
    }

    const paired = parse('on: tool\nmatch: cmd "git push", path_glob:src/**\nunless: cmd "git push --dry-run" | path_glob:src/safe/**\ndo: block');
    expect(regexMatches(paired, { event: "tool", fields: { tool: "bash", command: "git push" }, paths: ["src/bad.ts", "src/safe/ok.ts"] })).toBe(true);
    expect(regexMatches(paired, { event: "tool", fields: { tool: "bash", command: "git push" }, paths: ["src/safe/a.ts", "src/safe/ok.ts"] })).toBe(false);
    expect(regexMatches(paired, { event: "tool", fields: { tool: "bash", command: "git push --dry-run && git push" }, paths: ["src/safe/ok.ts", "src/bad.ts"] })).toBe(true);
  });

  test("Candidate A two-phase evalWithUnless handles residual cross-segment, wrappers, subshells, comments, and per-path", () => {
    const crossSeg = parse('on: tool\nmatch: command~^git.*&&.*echo\nunless: cmd "git push --dry-run"\ndo: block');
    expect(regexMatches(crossSeg, { event: "tool", fields: { tool: "bash", command: "git push --dry-run && echo ok" } })).toBe(false);
    expect(regexMatches(crossSeg, { event: "tool", fields: { tool: "bash", command: "git push --dry-run && git push --force && echo ok" } })).toBe(true);

    const bashOuter = parse('on: tool\nmatch: command~bash.*git\nunless: cmd "git push --dry-run"\ndo: block');
    expect(regexMatches(bashOuter, { event: "tool", fields: { tool: "bash", command: 'bash -c "git push --dry-run"' } })).toBe(false);
    expect(regexMatches(bashOuter, { event: "tool", fields: { tool: "bash", command: 'bash -c "git push --dry-run" && echo ok' } })).toBe(false);
    expect(regexMatches(bashOuter, { event: "tool", fields: { tool: "bash", command: 'bash -c "git push --dry-run && git push --force"' } })).toBe(true);

    const subshellRule = parse('on: tool\nmatch: command~git\\s+push\nunless: cmd "git push --dry-run"\ndo: block');
    expect(regexMatches(subshellRule, { event: "tool", fields: { tool: "bash", command: "echo $(git push --dry-run)" } })).toBe(false);
    expect(regexMatches(subshellRule, { event: "tool", fields: { tool: "bash", command: "echo $(git push --dry-run && git push --force)" } })).toBe(true);

    const emptyResidualRule = parse('on: tool\nmatch: cmd "git push" | command~^$\nunless: cmd "git push --dry-run"\ndo: block');
    expect(regexMatches(emptyResidualRule, { event: "tool", fields: { tool: "bash", command: "git push --dry-run" } })).toBe(false);

    const commentResidual = parse('on: tool\nmatch: command~#\\s*danger\nunless: cmd "git push --dry-run"\ndo: block');
    expect(regexMatches(commentResidual, { event: "tool", fields: { tool: "bash", command: "git push --dry-run # danger\necho ok" } })).toBe(false);

    const noMatchPath = parse('on: tool\nmatch: cmd "git push"\nunless: cmd "git push --dry-run" | path_glob:src/safe/**\ndo: block');
    expect(regexMatches(noMatchPath, { event: "tool", fields: { tool: "bash", command: "git push" }, paths: ["src/bad.ts", "src/safe/ok.ts"] })).toBe(true);
    expect(regexMatches(noMatchPath, { event: "tool", fields: { tool: "bash", command: "git push" }, paths: ["src/safe/a.ts", "src/safe/ok.ts"] })).toBe(false);

    const nonCmdPerPath = parse('on: tool\nmatch: tool~^edit$\nunless: path_glob:src/safe/**\ndo: block');
    expect(regexMatches(nonCmdPerPath, { event: "tool", fields: { tool: "edit" }, paths: ["src/bad.ts", "src/safe/ok.ts"] })).toBe(true);
    expect(regexMatches(nonCmdPerPath, { event: "tool", fields: { tool: "edit" }, paths: ["src/safe/a.ts", "src/safe/ok.ts"] })).toBe(false);
    expect(regexMatches(nonCmdPerPath, { event: "tool", fields: { tool: "edit" }, paths: [] })).toBe(true);

    const paddedAnchor = parse('on: tool\nmatch: command~--force$\nunless: cmd "git push --dry-run"\ndo: block');
    const longCmd = "git push --dry-run && git push " + "a".repeat(20_000) + " --force";
    expect(regexMatches(paddedAnchor, { event: "tool", fields: { tool: "bash", command: longCmd } })).toBe(false);

    const nonCmdRule = parse('on: tool\nmatch: tool~^bash$\nunless: cmd "git push --dry-run"\ndo: block');
    expect(regexMatches(nonCmdRule, { event: "tool", fields: { tool: "bash", command: "git push --dry-run" } })).toBe(false);
    expect(regexMatches(nonCmdRule, { event: "tool", fields: { tool: "bash", command: "git push --dry-run && git push --force" } })).toBe(true);

    const nonCmdGlobRule = parse('on: tool\nmatch: tool~^bash$, path_glob:src/**\nunless: cmd "git push --dry-run"\ndo: block');
    expect(regexMatches(nonCmdGlobRule, { event: "tool", fields: { tool: "bash", command: "git push --dry-run" }, paths: ["src/a.ts"] })).toBe(false);
    expect(regexMatches(nonCmdGlobRule, { event: "tool", fields: { tool: "bash", command: "git push --dry-run && git push --force" }, paths: ["src/a.ts"] })).toBe(true);

    const llmCmdRule = parse('on: tool\nmatch: llm:"is dangerous"\nunless: cmd "git push --dry-run"\ndo: block');
    expect(regexMatches(llmCmdRule, { event: "tool", fields: { tool: "bash", command: "git push --dry-run" } })).toBe(false);
    expect(regexMatches(llmCmdRule, { event: "tool", fields: { tool: "bash", command: "git push --dry-run && git push --force" } })).toBe(true);

    const llmPathRule = parse('on: tool\nmatch: llm:"is dangerous"\nunless: path_glob:src/safe/**\ndo: block');
    expect(regexMatches(llmPathRule, { event: "tool", fields: { tool: "edit" }, paths: ["src/bad.ts", "src/safe/ok.ts"] })).toBe(true);
    expect(regexMatches(llmPathRule, { event: "tool", fields: { tool: "edit" }, paths: ["src/safe/a.ts", "src/safe/ok.ts"] })).toBe(false);
  });

  test("args.<dotpath>~<regex> coerces scalars/arrays safely and ignores prototype keys", () => {
    const r = parse("on: tool\nmatch: tool~^mcp__, args.state~^closed$, args.count~^5$, args.tags~^prod$\ndo: block");
    expect(regexMatches(r, {
      event: "tool",
      fields: { tool: "mcp__x" },
      args: { state: "closed", count: 5, tags: ["dev", "prod"] },
    })).toBe(true);
    expect(regexMatches(r, {
      event: "tool",
      fields: { tool: "mcp__x" },
      args: { state: "closed", count: { n: 5 }, tags: ["prod"] },
    })).toBe(false);

    const proto = parse("on: tool\nmatch: args.constructor~.\ndo: block");
    expect(regexMatches(proto, { event: "tool", fields: { tool: "mcp__x" }, args: { a: 1 } })).toBe(false);
  });

  test("when: kind:, model~, and env: gate project and user rules per signal", () => {
    const rule = parse("on: tool\nmatch: command~deploy\nwhen: kind:deployer, model~sonnet, env:prod\ndo: block");
    const sig = { event: "tool" as const, fields: { command: "deploy" } };
    expect(eligible(rule, sig, { kind: "deployer", model: "Claude-Sonnet-4", env: "prod" })).toBe(true);
    expect(eligible(rule, sig, { kind: "coder", model: "claude-sonnet-4", env: "prod" })).toBe(false);
    expect(eligible(rule, sig, { kind: "deployer", model: "claude-haiku-4", env: "prod" })).toBe(false);
    expect(eligible(rule, sig, { kind: "deployer", model: "claude-sonnet-4", env: "dev" })).toBe(false);
    expect(eligible(rule, sig, {})).toBe(false);
    expect(evaluate([rule], sig, config(200), { kind: "deployer", model: "sonnet", env: "prod" }).block?.reflex.id).toBe("r");
    expect(evaluate([rule], sig, config(200), { kind: "deployer", model: "haiku", env: "prod" }).fired).toEqual([]);
  });

  test("when: model~ respects INPUT_CAP end-anchor semantics (does not match $ above 20k)", () => {
    const endAnchored = parse("on: tool\nmatch: command~ping\nwhen: model~sonnet$\ndo: block");
    const prefix = parse("on: tool\nmatch: command~ping\nwhen: model~^claude\ndo: block");
    const literalDollar = parse("on: tool\nmatch: command~ping\nwhen: model~\\$\ndo: block");
    const sig = { event: "tool" as const, fields: { command: "ping" } };

    // >20k model where "sonnet" lands inside the 20k slice but actual string ends in "-extra": $ must NOT match
    const overCapFalseEnd = "a".repeat(19_994) + "sonnet" + "-extra";
    expect(evaluate([endAnchored], sig, config(200), { model: overCapFalseEnd }).fired).toEqual([]);
    expect(evaluate([endAnchored], sig, config(200), { model: overCapFalseEnd }).block).toBeUndefined();

    // Exact 20k cap ending in "sonnet" DOES match
    const exactCapEnd = "a".repeat(19_994) + "sonnet";
    expect(evaluate([endAnchored], sig, config(200), { model: exactCapEnd }).block?.reflex.id).toBe("r");

    // Non-end-anchored and escaped literal $ still match within the 20k prefix
    expect(evaluate([prefix], sig, config(200), { model: `claude-${"x".repeat(20_000)}` }).block?.reflex.id).toBe("r");
    expect(evaluate([literalDollar], sig, config(200), { model: `${"a".repeat(19_990)}$extra` }).block?.reflex.id).toBe("r");

    // Flows sharing whenMetadataHolds obey the same end-anchor rule
    const flow = parseFlow("---\nflow: 1\nstart: prompt text~^go$\nwhen: model~sonnet$\n---\n## facts\nx: ok\n## s\nwhen: x=?\nact: cmd \"t\"\nok: => x=ok\nGo.\n## d\nwhen: x=ok\nterminal: done\nDone.\n", "/f.md", "user");
    if ("message" in flow) throw new Error(flow.message);
    expect(whenMetadataHolds(flow.when, { model: overCapFalseEnd })).toBe(false);
    expect(whenMetadataHolds(flow.when, { model: exactCapEnd })).toBe(true);
  });
});
