import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { harnessProblem, isMultiMatcher, machinePathProblem, parseFieldMultiMatcher, parseFlowMatcherExpr, parseReflex, splitMultiMatcher } from "../../src/core/parse.ts";
import type { Reflex, ReflexError } from "../../src/types.ts";

const PATH = "C:/repo/.reflex/pnpm.md";

const fm = (frontmatter: string, body = "Use pnpm instead.") => `---\n${frontmatter}\n---\n${body}`;

const asError = (r: Reflex | ReflexError): ReflexError => {
  expect("message" in r).toBe(true);
  return r as ReflexError;
};

describe("parseReflex", () => {
  test("defaults: state active, bare regex has no field, body trimmed, id from stem", () => {
    const r = parseReflex(fm("on: tool\nmatch: ^npm\ndo: inject\n", "\n\nBody here.\n\n"), PATH, "project");
    if ("message" in r) throw new Error(`unexpected parse error: ${r.message}`);
    if (r.match.kind !== "regex") throw new Error("expected regex matcher");
    expect(r.state).toBe("active");
    expect(r.when).toEqual([]);
    expect(r.match.field).toBeUndefined();
    expect(r.match.source).toBe("^npm");
    expect(r.match.regex.flags).toContain("i");
    expect(r.body).toBe("Body here.");
    expect(r.id).toBe("pnpm");
    expect(r.scope).toBe("project");
  });

  test("tolerates CRLF and BOM", () => {
    const content = "\uFEFF---\r\non: prompt\r\nmatch: hello\r\ndo: inject\r\n---\r\nHi\r\n";
    const r = parseReflex(content, PATH, "user");
    if ("message" in r) throw new Error(`unexpected parse error: ${r.message}`);
    expect(r.on).toBe("prompt");
    expect(r.body).toBe("Hi");
  });

  test("unknown key is an error", () => {
    expect(asError(parseReflex(fm("on: tool\nmatch: x\ndo: inject\nseverity: high"), PATH, "project")).message).toContain(
      'unknown frontmatter key "severity"',
    );
  });

  test("missing on / match / do are errors", () => {
    expect(asError(parseReflex(fm("match: x\ndo: inject"), PATH, "project")).message).toContain('"on"');
    expect(asError(parseReflex(fm("on: tool\ndo: inject"), PATH, "project")).message).toContain('"match"');
    expect(asError(parseReflex(fm("on: tool\nmatch: x"), PATH, "project")).message).toContain('"do"');
  });

  test("bad enum values are errors", () => {
    expect(asError(parseReflex(fm("on: tools\nmatch: x\ndo: inject"), PATH, "project")).message).toContain("on");
    expect(asError(parseReflex(fm("on: tool\nmatch: x\ndo: explode"), PATH, "project")).message).toContain("do");
    expect(asError(parseReflex(fm("on: tool\nmatch: x\ndo: inject\nstate: paused"), PATH, "project")).message).toContain("state");
  });

  test("regex compile failure is an error", () => {
    expect(asError(parseReflex(fm("on: tool\nmatch: ^[unclosed\ndo: inject"), PATH, "project")).message).toContain(
      "invalid match regex",
    );
  });

  test("regex longer than 300 chars is an error", () => {
    expect(asError(parseReflex(fm(`on: tool\nmatch: ${"a".repeat(301)}\ndo: inject`), PATH, "project")).message).toContain(
      "match regex is 301 chars, cap 300",
    );
  });

  test("field~ regex sets field; anything else is a bare regex", () => {
    const withField = parseReflex(fm("on: tool\nmatch: command~^(npm|npx)\\b\ndo: block"), PATH, "project") as Reflex;
    if (withField.match.kind !== "regex") throw new Error("expected regex matcher");
    expect(withField.match.field).toBe("command");
    expect(withField.match.source).toBe("^(npm|npx)\\b");
    expect(withField.match.regex.test("NPM install")).toBe(true); // case-insensitive

    // uppercase prefix is not a field — the whole thing is the regex source
    const bareUpper = parseReflex(fm("on: tool\nmatch: Command~x\ndo: inject"), PATH, "project") as Reflex;
    if (bareUpper.match.kind !== "regex") throw new Error("expected regex matcher");
    expect(bareUpper.match.field).toBeUndefined();
    expect(bareUpper.match.source).toBe("Command~x");

    // leading ~ is not a field either
    const bareTilde = parseReflex(fm("on: tool\nmatch: ~x\ndo: inject"), PATH, "project") as Reflex;
    if (bareTilde.match.kind !== "regex") throw new Error("expected regex matcher");
    expect(bareTilde.match.field).toBeUndefined();
    expect(bareTilde.match.source).toBe("~x");
  });

  test("match value may contain colons", () => {
    const r = parseReflex(fm("on: result\nmatch: error TS\\d+:\ndo: inject"), PATH, "project") as Reflex;
    if (r.match.kind !== "regex") throw new Error("expected regex matcher");
    expect(r.match.source).toBe("error TS\\d+:");
  });

  test("when: parses has: and remote~ clauses", () => {
    const r = parseReflex(
      fm("on: tool\nmatch: x\ndo: inject\nwhen: has:pnpm-lock.yaml, remote~github\\.com/example-org"),
      PATH,
      "pack",
    ) as Reflex;
    expect(r.when).toHaveLength(2);
    expect(r.when[0]).toEqual({ kind: "has", file: "pnpm-lock.yaml" });
    const remote = r.when[1];
    expect(remote?.kind).toBe("remote");
    if (remote?.kind === "remote") {
      expect(remote.regex.test("https://github.com/example-org/reflex")).toBe(true);
      expect(remote.regex.test("https://gitlab.com/example-org/reflex")).toBe(false);
      expect(remote.regex.flags).toBe("i");
    }
  });

  test("once: defaults to turn, accepts session, rejects anything else", () => {
    const dflt = parseReflex(fm("on: stop\nmatch: x\ndo: ask"), PATH, "pack") as Reflex; // do: ask keeps the default-once assertion reachable now that stop+block requires once: session
    expect(dflt.once).toBe("turn");
    const session = parseReflex(fm("on: stop\nmatch: x\ndo: block\nonce: session"), PATH, "pack") as Reflex;
    expect(session.once).toBe("session");
    expect(asError(parseReflex(fm("on: stop\nmatch: x\ndo: block\nonce: daily"), PATH, "pack")).message).toContain("once");
  });

  test("on: stop + do: block requires once: session", () => {
    for (const frontmatter of ["on: stop\nmatch: x\ndo: block", "on: stop\nmatch: x\ndo: block\nonce: turn"]) {
      const parsed = parseReflex(fm(frontmatter), PATH, "pack");
      expect("message" in parsed).toBe(true);
      expect(asError(parsed).message).toContain("on: stop + do: block requires once: session");
      // shadow does not rescue a stop-blocking guard either
      const shadow = parseReflex(fm(`${frontmatter}\nstate: shadow`), PATH, "pack");
      expect("message" in shadow).toBe(true);
    }
    expect("message" in parseReflex(fm("on: stop\nmatch: x\ndo: block\nonce: session"), PATH, "pack")).toBe(false);
    // other stop actions are not frequency-gated by this rule
    expect("message" in parseReflex(fm("on: stop\nmatch: x\ndo: inject"), PATH, "pack")).toBe(false);
    expect("message" in parseReflex(fm("on: stop\nmatch: x\ndo: ask"), PATH, "pack")).toBe(false);
  });

  test("documented >=N tool_calls idiom parses with pinned field and anchored regex", () => {
    const r = parseReflex(
      fm("on: stop\nmatch: tool_calls~^(?:[5-9]|[1-9][0-9]+)$\ndo: block\nonce: session"),
      PATH,
      "pack",
    ) as Reflex;
    if (r.match.kind !== "regex") throw new Error("expected regex matcher");
    expect(r.match.field).toBe("tool_calls");
    expect(r.match.source).toBe("^(?:[5-9]|[1-9][0-9]+)$");
    for (const n of ["5", "12", "100"]) expect(r.match.regex.test(n)).toBe(true);
    for (const n of ["0", "4"]) expect(r.match.regex.test(n)).toBe(false);
  });

  test("empty match is rejected, not a catch-all", () => {
    for (const m of ["match: ", "match: text~"]) {
      expect("message" in parseReflex(fm(`on: tool\n${m}\ndo: inject`), PATH, "project")).toBe(true);
    }
  });

  test("result guards are rejected instead of silently accepted", () => {
    for (const action of ["block", "ask"]) {
      const parsed = parseReflex(fm(`on: result\nmatch: error\ndo: ${action}`), PATH, "project");
      expect("message" in parsed).toBe(true);
      expect(asError(parsed).message).toContain(action as string);
      expect(asError(parsed).message).toContain("inject");
      // shadow does not rescue an unsupported guard
      const shadow = parseReflex(fm(`on: result\nmatch: error\ndo: ${action}\nstate: shadow`), PATH, "project");
      expect("message" in shadow).toBe(true);
    }
    const ok = parseReflex(fm("on: result\nmatch: error\ndo: inject"), PATH, "project");
    expect("message" in ok).toBe(false);
  });

  test("unparsable when clause is an error", () => {
    expect(asError(parseReflex(fm("on: tool\nmatch: x\ndo: inject\nwhen: maybe"), PATH, "user")).message).toContain(
      "unparsable when clause",
    );
    expect(asError(parseReflex(fm("on: tool\nmatch: x\ndo: inject\nwhen: has:"), PATH, "user")).message).toContain("has no file");
  });

  test("when: failed parses on result and is rejected on every other event", () => {
    const r = parseReflex(fm("on: result\nmatch: text~(?:^|\\n)Error: X\ndo: inject\nwhen: has:package.json, failed"), PATH, "project");
    if ("message" in r) throw new Error(r.message);
    expect(r.when).toEqual([{ kind: "has", file: "package.json" }, { kind: "failed" }]);
    for (const on of ["tool", "prompt", "stop"]) {
      expect(asError(parseReflex(fm(`on: ${on}\nmatch: x\ndo: inject\nwhen: failed`), PATH, "user")).message).toContain("only to on: result");
    }
  });

  test("a repeated key is rejected instead of overriding the first value", () => {
    // `do: block` followed by `do: inject` must not quietly turn a guard into a hint
    expect(asError(parseReflex(fm("on: tool\nmatch: x\ndo: block\ndo: inject"), PATH, "user")).message).toContain(
      'duplicate frontmatter key "do"',
    );
    expect(asError(parseReflex(fm("on: tool\nmatch: x\ndo: inject\nmatch: y"), PATH, "user")).message).toContain("duplicate");
  });

  test("has: must stay inside the repo", () => {
    for (const file of ["../marker", "a/../../marker", "..\\marker", "/etc/passwd", process.platform === "win32" ? "C:\\x" : "/x"]) {
      expect(asError(parseReflex(fm(`on: tool\nmatch: x\ndo: inject\nwhen: has:${file}`), PATH, "pack")).message).toContain(
        "inside the repo",
      );
    }
    expect("message" in parseReflex(fm("on: tool\nmatch: x\ndo: inject\nwhen: has:.github/workflows/ci.yml"), PATH, "pack")).toBe(false);
  });

  test("missing fences are errors", () => {
    expect(asError(parseReflex("on: tool\n---\nbody", PATH, "project")).message).toContain("opening");
    expect(asError(parseReflex("---\non: tool\nmatch: x\ndo: inject", PATH, "project")).message).toContain("closing");
  });

  test("hash is sha256 of the original content (BOM/CRLF untouched)", () => {
    const content = "---\r\non: tool\r\nmatch: x\r\ndo: inject\r\n---\r\nb\r\n";
    const r = parseReflex(content, PATH, "project") as Reflex;
    expect(r.hash).toBe(createHash("sha256").update(content, "utf8").digest("hex"));
  });

  test("harnessProblem rejects machine-specific paths and usernames (#80)", () => {
    const footer = "\n<!-- reflex: learned 2026-10-18 · project=_harness · tool=bash · sig=missing -->";
    const make = (match: string, body: string) =>
      parseReflex(`---\non: result\nmatch: ${match}\ndo: inject\nonce: session\nstate: shadow\n---\n${body}${footer}`, PATH, "harness") as Reflex;
    expect(harnessProblem(make("missing", "Run `scripts/tool.exe` from repo root."))).toBeUndefined();
    for (const badBody of ["run C:/Users/x/tool.exe", "run C:\\Users\\x\\tool.exe", "run /Users/x/tool", "run /home/x/tool", "run ~/tool.sh"]) {
      expect(harnessProblem(make("missing", badBody))).toContain("machine-specific");
    }
    for (const badMatch of ["C:/Users/x/tool", "/Users/x/tool", "~/tool"]) {
      expect(harnessProblem(make(badMatch, "Run `scripts/tool.exe`."))).toContain("machine-specific");
    }
    expect(machinePathProblem("check alice_custom_user workspace", "alice_custom_user")).toContain("machine-specific");
    expect(machinePathProblem("check scripts/tool.exe", "alice_custom_user")).toBeUndefined();
  });
  test("exponential capture-resolution work is a validation error (#180)", () => {
    // Each capture backreferences the previous one twice, and the trailing lookbehind references
    // the last capture, so resolving that branch's width re-resolves every earlier capture 2^N
    // times (captureResolver runs before project trust). Excessive resolution work must be a
    // normal parse validation error, not a successful parse after millions of width computations.
    let chain = "(a)";
    for (let k = 2; k <= 22; k++) chain += `(b\\${k - 1}\\${k - 1})`;
    chain += "(?<=\\22)";
    expect("message" in parseReflex(fm(`on: tool\nmatch: ${chain}\ndo: inject`), PATH, "project")).toBe(true);
  });
  test("capture-resolution exhaustion masked by a {0} repeat is a validation error (#180)", () => {
    // The doubling chain, then a capture whose body is `b\22{0}`: the exhausted resolver
    // reports no width for \22, but the {0} repeat masks that to width 0, so \23 still
    // resolves and the regex parses. Crossing the resolution-work cap must itself surface
    // as a validation error — masked or not.
    let chain = "(a)";
    for (let k = 2; k <= 22; k++) chain += `(b\\${k - 1}\\${k - 1})`;
    chain += "(b\\22{0})(?<=\\23)";
    expect("message" in parseReflex(fm(`on: tool\nmatch: ${chain}\ndo: inject`), PATH, "project")).toBe(true);
  });
  test("pure capture-doubling chain in a lookbehind stays a validation error (#180)", () => {
    // The review family in its exact unpadded shape — (a)(\1\1)(\2\2)…(\21\21)(?<=\22): the
    // captureResolver step budget already bounds it, and this pins that bound so the
    // pre-budget width expansion cannot reopen.
    let chain = "(a)";
    for (let k = 2; k <= 22; k++) chain += `(\\${k - 1}\\${k - 1})`;
    chain += "(?<=\\22)";
    expect("message" in parseReflex(fm(`on: tool\nmatch: ${chain}\ndo: inject`), PATH, "project")).toBe(true);
  });
  test("nullable doubling chain under a repeat is a validation error even when the body is not nullable (#180)", () => {
    // refNullable re-resolves every earlier capture twice per level (2^N) with no budget.
    // The repeated group's body ends in a literal, so the analysis concludes "not nullable"
    // and no portability error fires today — the rule parses after millions of nullable
    // calls. Exhaustion must surface as a validation error independent of the computed result.
    let chain = "()";
    for (let k = 2; k <= 21; k++) chain += `(\\${k - 1}\\${k - 1})`;
    chain += "(\\21z)*\\22";
    expect("message" in parseReflex(fm(`on: tool\nmatch: ${chain}\ndo: inject`), PATH, "project")).toBe(true);
  });

  test("splitMultiMatcher / isMultiMatcher / parseFieldMultiMatcher preserve {m,n}, {m,}, [...], (...), and \\, while keeping collapse semantics", () => {
    expect(isMultiMatcher("tool~^(?:edit|write)$,path~^src/[a-z]{2,4}\\.ts$")).toBe(true);
    expect(splitMultiMatcher("tool~^(?:edit|write)$,path~^src/[a-z]{2,4}\\.ts$")).toEqual([
      "tool~^(?:edit|write)$",
      "path~^src/[a-z]{2,4}\\.ts$",
    ]);
    expect(splitMultiMatcher("command~^(?:foo,bar)\\,baz$ , path~^src/[a,path~x]{2,}\\.ts$")).toEqual([
      "command~^(?:foo,bar)\\,baz$",
      "path~^src/[a,path~x]{2,}\\.ts$",
    ]);
    // Escaped backslash before delimiter splits; escaped comma does not.
    expect(splitMultiMatcher("command~^foo\\\\,path~^bar$")).toEqual(["command~^foo\\\\", "path~^bar$"]);
    expect(splitMultiMatcher("tool~edit\\,path~^src/")).toBeUndefined();
    // Leading/middle/trailing empty segments or missing field~ collapse to undefined (single regex).
    expect(splitMultiMatcher("tool~edit,")).toBeUndefined();
    expect(splitMultiMatcher(",path~^src/")).toBeUndefined();
    expect(splitMultiMatcher("tool~edit, , path~^src/")).toBeUndefined();
    expect(splitMultiMatcher('llm:"a,tool~b",path~^x$')).toBeUndefined();
    // Unclosed '[' or '(' does not throw or hang.
    expect(splitMultiMatcher("tool~[a,path~b")).toBeUndefined();
    expect(splitMultiMatcher("tool~(a,path~b")).toBeUndefined();

    const parsed = parseFieldMultiMatcher("tool~^(?:edit|write)$,path~^src/[a-z]{2,4}\\.ts$", ["tool", "command", "path"]);
    expect(typeof parsed).not.toBe("string");
    if (typeof parsed !== "string") {
      expect(parsed.kind).toBe("and");
      expect(parsed.matchers.map((m) => [m.field, m.source])).toEqual([
        ["tool", "^(?:edit|write)$"],
        ["path", "^src/[a-z]{2,4}\\.ts$"],
      ]);
    }
    expect(parseFieldMultiMatcher("path~^a{1,2}$,unknown~b", ["tool", "path"])).toContain('field "unknown" is not one of');
    expect(parseFieldMultiMatcher("path~^a{1,2}$,path~^b$", ["tool", "path"])).toContain('match repeats field "path"');
    expect(parseFieldMultiMatcher("path~^a{1,2}$,command~", ["tool", "command", "path"])).toContain("match has no regex");

    const r = parseReflex(fm("on: tool\nmatch: tool~^(?:edit|write)$,path~^src/[a-z]{2,4}\\.ts$\ndo: block"), PATH, "pack") as Reflex;
    expect(r.match.kind).toBe("and");
    if (r.match.kind === "and") {
      expect(r.match.matchers).toHaveLength(2);
      const second = r.match.matchers[1]!;
      expect(second.kind).toBe("regex");
      if (second.kind === "regex") {
        expect(second.regex.test("src/ab.ts")).toBe(true);
        expect(second.regex.test("src/a.ts")).toBe(false);
      }
    }
  });
});

describe("Grammar v1.1 parsing & ReDoS validation", () => {
  test("parses unless:, cmd, path_glob:, args., pipe OR, and comma AND", () => {
    const r = parseReflex(
      fm('on: tool\nmatch: tool~^bash$, cmd "git push" | tool~^edit$, path_glob:src/**/*.ts\nunless: cmd "git push --dry-run" | path_glob:**/*.test.ts\ndo: block'),
      PATH,
      "project",
    );
    if ("message" in r) throw new Error(r.message);
    expect(r.match.kind).toBe("or");
    expect(r.unless?.kind).toBe("or");

    const mcp = parseReflex(
      fm("on: tool\nmatch: tool~^mcp__, args.state~^closed$, args.repo.owner~^acme$\nunless: args.labels~allow\ndo: block"),
      PATH,
      "project",
    );
    if ("message" in mcp) throw new Error(mcp.message);
    expect(mcp.match.kind).toBe("and");
    expect(mcp.unless?.kind).toBe("args");
  });

  test("rejects malformed unless:, v1.1 matchers on non-tool events, bad args dotpaths, and duplicates", () => {
    expect(asError(parseReflex(fm("on: tool\nmatch: foo\nunless:\ndo: block"), PATH, "project")).message).toContain("unless");
    expect(asError(parseReflex(fm('on: tool\nmatch: foo\nunless: llm:"ok"\ndo: block'), PATH, "project")).message).toContain("llm");
    expect(asError(parseReflex(fm(`on: tool\nmatch: foo\nunless: ${"a".repeat(301)}\ndo: block`), PATH, "project")).message).toContain("301 chars, cap 300");
    expect(asError(parseReflex(fm('on: prompt\nmatch: cmd "git push"\ndo: inject'), PATH, "project")).message).toContain("tool");
    expect(asError(parseReflex(fm("on: prompt\nmatch: path_glob:src/*.ts\ndo: inject"), PATH, "project")).message).toContain("tool");
    expect(asError(parseReflex(fm("on: tool\nmatch: args.a~x, args.a~y\ndo: block"), PATH, "project")).message).toContain('repeats field "args.a"');
    expect(asError(parseReflex(fm("on: tool\nmatch: args.a..b~x\ndo: block"), PATH, "project")).message).toContain("dotpath");
  });

  test("rejects catastrophic ReDoS across match:, unless:, args., and when: remote~", () => {
    for (const pat of [
      "^(a+)+$",
      "(a|a)+b",
      "([a-z]+)*$",
      "(a+){2,}",
      "(?=(a+)+b)\\1",
      "(?=((a+)+))\\1",
      "(?:ab|cd|ef|a|b|c|d|e|f|g|h|aa|bb)+z",
      "(?:[a-z]{1,4}[a-z]{1,4})+!",
      "(?:foo|bar|baz|qux|quux|corge|grault|garply|waldo|fred|plugh|xyzzy|thud|a|aa)+!",
      ".*a.*a.*a.*a.*a.*a.*b",
      "a+a+a+a+a+a+a+$",
      "((a+)\\1)+b",
      "(?:(a+)\\2)+b(c)?",
      "(?<a>(?<b>a+)\\k<a>)+b",
      "(([a-z]+)\\1)+!",
      "((?:a|b)+\\1)+c",
      "a{1,50}a{1,50}a{1,50}a{1,50}a{1,50}b",
      "(?:a|aa)".repeat(25) + "b",
      "(?:a|aa|aaa){11}b",
      "(?:a|a{2}|a{3}|a{4}|a{5}){7}b",
      "(?:a|aa){10}b",
      "a{1,8}a{1,8}a{1,8}b",
      "(?:a|b|ab){10}c",
      "((?:a|b)+\\2)(a+)c",
      "a+a+b",
      "^a+a+a+b",
      "^.*(?=a+a+b)",
      "(?:\\s|x)*x(?:\\s|x)*y",
      "(?:\\s|x)*x(?:\\s|y)*y(?:\\s|x)*!",
      "(?!(a))(b+\\1)+c",
      "(?<!(a))(b+\\1)+c",
      "(a)?(b+\\1)+c",
      "(?:(a)|x)(b+\\1)+c",
      "(?:(?<k>a)|x)(b+\\k<k>)+c",
      "(?:(a)|(b+\\1))+c",
      "(?:(a)x|(b+\\1))+c",
      "(?!(?!(a))(b+\\1)+c)",
      "(?:(?<k>a+)|(?<k>b))\\k<k>+d",
      "(?:(?<k>a+)|(?<k>b))\\k<k>\\k<k>d",
      "(?:(?<k>a+)|(?<k>b))(?:x|\\k<k>)+d",
      "(?:(?!(?<k>b))x|(?<k>a+))\\k<k>+d",
      "(?:(?!(?<k>b))x|(?<k>a+))\\k<k>a+d",
      "(?:(?<k>a+)|(?!(?<k>b))x)\\k<k>+d",
      "(?:a|c)+c(?:a|aa){3}z",
      "(?:a|c)+c(?:a|aa){6}z",
      "(?:a|c)+c(?:a|aa){7}z",
      "(?:a|c)+c(?:a|aa){8}z",
      "^a{1,2}a{1,2}a{1,2}a{1,2}a{1,2}a{1,2}a+a+b",
      "^(?:a|aa){3}a+a+b",
      "^(?:a|aa){5}a+a+b",
      "^a+a+(?:a|aa){3}b",
      ".*c(?:a|aa){4}z",
      "^(?!.*(?:a|c)+c(?:a|aa){6}z)",
    ]) {
      expect(asError(parseReflex(fm(`on: tool\nmatch: ${pat}\ndo: block`), PATH, "project")).message).toContain("invalid match regex");
      expect(asError(parseReflex(fm(`on: tool\nmatch: ok\nunless: ${pat}\ndo: block`), PATH, "project")).message).toContain("invalid match regex");
      expect(asError(parseReflex(fm(`on: tool\nmatch: args.body~${pat}\ndo: block`), PATH, "project")).message).toContain("invalid match regex");
    }
    for (const pat of [
      "^(a)(\\1)?\\2$",
      "^(a)(\\1)*\\2$",
      "(a)(b+\\1)+c",
      "^a+a+b",
      "^((?:a|b)+\\2)(a+)c",
      "(?:(?<k>a)|(?<k>b))\\k<k>d",
      "^(?:cd\\s+(?:\"[^\"]*\"|'[^']*'|[^\"'\\s]\\S*)\\s*(?:&&|;)\\s*)*npm\\s+test(?=\\s|$)",
      "(?=\\.{19736}(?<thread>thr-abcd))",
    ]) {
      expect("message" in parseReflex(fm(`on: tool\nmatch: ${pat}\ndo: inject`), PATH, "project")).toBe(false);
    }
    for (const pat of ["^(a+)+$", "(a|a)+b", "([a-z]+)*$", "(?:[a-z]+)+", "(?=(a+)+b)\\1", "a+a+a+a+a+a+a+$"]) {
      expect(asError(parseReflex(fm(`on: tool\nwhen: remote~${pat}\nmatch: ok\ndo: block`), PATH, "project")).message).toContain("invalid remote regex");
    }
  });

  test("parseWhen keeps commas inside {m,n}, [...], and (...) intact", () => {
    const r = parseReflex(fm("on: tool\nwhen: remote~[a-z]{1,3}, failed\nmatch: ok\ndo: inject"), PATH, "pack");
    expect("message" in r).toBe(true);
    const ok = parseReflex(fm("on: result\nwhen: remote~[a-z]{1,3}, failed\nmatch: ok\ndo: inject"), PATH, "pack");
    if ("message" in ok) throw new Error(ok.message);
    expect(ok.when).toHaveLength(2);
    expect(ok.when[0]?.kind).toBe("remote");
    expect(ok.when[1]?.kind).toBe("failed");

    const single = parseReflex(fm("on: tool\nwhen: remote~[a-z]{1,3}\nmatch: ok\ndo: inject"), PATH, "pack");
    if ("message" in single) throw new Error(single.message);
    expect(single.when).toHaveLength(1);
    expect(single.when[0]?.kind).toBe("remote");
  });

  test("parseWhen supports kind:, model~, and env: with crisp diagnostics and 300-char cap", () => {
    const ok = parseReflex(
      fm("on: tool\nwhen: kind:deployer, model~sonnet-[0-9]{1,2}, env:prod, has:package.json, !flow:user/ship#s1\nmatch: ok\ndo: block"),
      PATH,
      "project",
    );
    if ("message" in ok) throw new Error(ok.message);
    expect(ok.when.map((c) => c.kind)).toEqual(["kind", "model", "env", "has", "flow"]);

    const cases: [string, string][] = [
      ["kind:", "has no role"],
      ["kind:a/b", "invalid role"],
      ["env:", "has no env"],
      ["env:a/b", "invalid env"],
      ["model~", "has no regex"],
      ["model~(", "invalid model regex"],
      ["model~(a+)+", "invalid model regex"],
      [`model~${"a".repeat(301)}`, "301 chars, cap 300"],
      ['model~llm:"hi"', "llm predicates are not allowed"],
    ];
    for (const [clause, expected] of cases) {
      const msg = asError(parseReflex(fm(`on: prompt\nwhen: ${clause}\nmatch: x\ndo: inject`), PATH, "user")).message;
      expect(msg).toContain(expected);
      expect(msg).not.toContain("unparsable when clause");
    }
  });

  test('splitTopLevel preserves quotes inside cmd "..." in any comma-AND position within | alternations', () => {
    const parsed = parseReflex(
      fm('on: tool\nmatch: tool~^bash$,cmd "gh pr create|merge|ready" | tool~^bash$,cmd "git push"\ndo: block'),
      PATH,
      "user",
    );
    if ("message" in parsed) throw new Error(parsed.message);
    expect(parsed.match.kind).toBe("or");
    if (parsed.match.kind === "or") {
      expect(parsed.match.matchers).toHaveLength(2);
    }
  });

  test('splitTopLevel ignores cmd " inside field~ regexes while respecting real cmd "..." quotes', () => {
    const withRegexCmdQuote = parseFlowMatcherExpr('command~foo cmd "a | tool~^bash$', ["tool", "command"], true);
    expect(typeof withRegexCmdQuote).not.toBe("string");
    if (typeof withRegexCmdQuote !== "string") {
      expect(withRegexCmdQuote.kind).toBe("or");
      if (withRegexCmdQuote.kind === "or") {
        expect(withRegexCmdQuote.matchers).toHaveLength(2);
        expect(withRegexCmdQuote.matchers[0]).toMatchObject({ kind: "regex", field: "command", source: 'foo cmd "a' });
        expect(withRegexCmdQuote.matchers[1]).toMatchObject({ kind: "regex", field: "tool", source: "^bash$" });
      }
    }

    const withRealCmdQuote = parseFlowMatcherExpr('tool~^bash$, cmd "a|b"', ["tool", "command"], true);
    expect(typeof withRealCmdQuote).not.toBe("string");
    if (typeof withRealCmdQuote !== "string") {
      expect(withRealCmdQuote.kind).toBe("and");
      if (withRealCmdQuote.kind === "and") {
        expect(withRealCmdQuote.matchers).toHaveLength(2);
        expect(withRealCmdQuote.matchers[1]).toMatchObject({ kind: "cmd", pattern: "a|b" });
      }
    }

    const tightPipeCmd = parseFlowMatcherExpr('tool~^bash$|cmd "a,b"', ["tool", "command"], true);
    expect(typeof tightPipeCmd).not.toBe("string");
    if (typeof tightPipeCmd !== "string") {
      expect(tightPipeCmd.kind).toBe("or");
      if (tightPipeCmd.kind === "or") {
        expect(tightPipeCmd.matchers).toHaveLength(2);
        expect(tightPipeCmd.matchers[1]).toMatchObject({ kind: "cmd", pattern: "a,b" });
      }
    }
  });

  test("documents pinned single-atom match: vs comma-AND match: and unless: field validation", () => {
    // Legacy single-atom match: keeps checkSingleField=false (pinned by P2 roundtrip & headroom tests),
    // while comma-AND match: and unless: strictly enforce MATCH_FIELDS[on].
    const legacySingle = parseReflex(fm("on: prompt\nmatch: command~foo\ndo: inject"), PATH, "project");
    expect("message" in legacySingle).toBe(false);
    const andErr = asError(parseReflex(fm("on: prompt\nmatch: text~ok,command~foo\ndo: inject"), PATH, "project"));
    const unlessErr = asError(parseReflex(fm("on: prompt\nmatch: text~ok\nunless: command~foo\ndo: inject"), PATH, "project"));
    expect(andErr.message).toContain('field "command" is not one of text');
    expect(unlessErr.message).toContain('field "command" is not one of text');
  });
});
