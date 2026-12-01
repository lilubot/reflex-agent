import { describe, expect, test } from "bun:test";
import { parseReflex } from "../../src/core/parse";
import type { HistorySession } from "../../src/loop/harvest";
import { type FireVerdict, replay } from "../../src/loop/replay";
import type { LogRow, Reflex } from "../../src/types";

// One distilled result-advice rule; the judge decides what the agent's next same-tool call means.
const advice = parseReflex("---\non: result\nmatch: text~^Error: disk quota\ndo: inject\nonce: session\n---\nFree space before retrying.\n", "a.md", "project");
if ("message" in advice) throw new Error(advice.message);
const rule: Reflex = { ...advice, state: "active" };

const session = (next: Extract<LogRow, { kind: "tool" }>): HistorySession => ({
  session: "s1",
  cwd: "/repo",
  start: 0,
  rows: [
    { ts: 0, kind: "tool", tool: "bash", command: "npm run build", args: ["command"], call: "c1" },
    { ts: 1, kind: "result", tool: "bash", error: true, text: "Error: disk quota exceeded", call: "c1" },
    { ...next, call: "c2" },
    { ts: 3, kind: "result", tool: next.tool, error: false, text: "ok", call: "c2" },
  ],
});
const verdicts = (next: Extract<LogRow, { kind: "tool" }>): FireVerdict[] => {
  const out: FireVerdict[] = [];
  replay([session(next)], [rule], new Set([rule]), () => 1, { fire: (_r, v) => out.push(v), error: () => { } });
  return out;
};

describe("replay: distilled advice is wrong only after an unchanged retry passes (#64)", () => {
  test("the identical command retried and passing is a transient error: wrong", () => {
    expect(verdicts({ ts: 2, kind: "tool", tool: "bash", command: "npm run build", args: ["command"] })).toEqual(["wrong"]);
  });

  test("a different command with the same argument keys is not a retry: never wrong", () => {
    expect(verdicts({ ts: 2, kind: "tool", tool: "bash", command: "rm -rf dist/cache", args: ["command"] })).toEqual(["neutral"]);
  });

  test("a path tool's call is not provably unchanged (its body is not logged): never wrong", () => {
    const edit = (path: string): HistorySession => ({
      ...session({ ts: 2, kind: "tool", tool: "edit", path, args: ["input", "path"] }),
      rows: [
        { ts: 0, kind: "tool", tool: "edit", path, args: ["input", "path"], call: "c1" },
        { ts: 1, kind: "result", tool: "edit", error: true, text: "Error: disk quota exceeded", call: "c1" },
        { ts: 2, kind: "tool", tool: "edit", path, args: ["input", "path"], call: "c2" },
        { ts: 3, kind: "result", tool: "edit", error: false, text: "ok", call: "c2" },
      ],
    });
    const out: FireVerdict[] = [];
    replay([edit("src/a.ts")], [rule], new Set([rule]), () => 1, { fire: (_r, v) => out.push(v), error: () => { } });
    expect(out).toEqual(["neutral"]);
  });
});

describe("replay: command-token delta verdicts (#74)", () => {
  const parsed = parseReflex("---\non: result\nmatch: text~^Error: env required\ndo: inject\nonce: session\n---\nThis error was resolved by adding `--env test`.\n", "d.md", "project");
  if ("message" in parsed) throw new Error(parsed.message);
  const flagRule: Reflex = { ...parsed, state: "active" };
  /** a failing bash call on `node test.cjs`, then one next same-tool call */
  const episode = (nextCommand: string, nextOk: boolean): HistorySession => ({
    session: "s1",
    cwd: "/repo",
    start: 0,
    rows: [
      { ts: 0, kind: "tool", tool: "bash", command: "node test.cjs", args: ["command"], call: "c1" },
      { ts: 1, kind: "result", tool: "bash", error: true, text: "Error: env required for tests", call: "c1" },
      { ts: 2, kind: "tool", tool: "bash", command: nextCommand, args: ["command"], call: "c2" },
      { ts: 3, kind: "result", tool: "bash", error: !nextOk, text: nextOk ? "ok" : "Error: env required still", call: "c2" },
    ],
  });
  const verdicts = (nextCommand: string, nextOk: boolean): FireVerdict[] => {
    const out: FireVerdict[] = [];
    replay([episode(nextCommand, nextOk)], [flagRule], new Set([flagRule]), () => 1, { fire: (_r, v) => out.push(v), error: () => { } });
    return out;
  };

  test("the next call applying the flag and passing is helpful", () => {
    expect(verdicts("node test.cjs --env test", true)).toEqual(["helpful"]);
  });

  test("the next call applying the flag and failing is wrong", () => {
    expect(verdicts("node test.cjs --env test", false)).toEqual(["wrong"]);
  });

  test("an unchanged retry (the shape it already had) is neutral", () => {
    expect(verdicts("node test.cjs", true)).toEqual(["neutral"]);
  });

  test("a different program carrying the same flag is not the delta applied: neutral", () => {
    expect(verdicts("deploy --env test", true)).toEqual(["neutral"]);
  });

  test("the flag's value token reappearing under another flag is not adoption: neutral (#87)", () => {
    expect(verdicts("node test.cjs --env prod --label test", true)).toEqual(["neutral"]);
  });

  test("the flag present but immediately followed by a different value is not adoption: neutral (#87)", () => {
    expect(verdicts("node test.cjs --env prod", true)).toEqual(["neutral"]);
  });

  test("the '=' spelling of the same flag and value adopts the unit", () => {
    expect(verdicts("node test.cjs --env=test", true)).toEqual(["helpful"]);
  });

  /** an arbitrary delta rule judged over one failing call and one next same-tool call */
  const judged = (body: string, fail: string, next: string, nextOk: boolean): FireVerdict[] => {
    const parsed = parseReflex(`---\non: result\nmatch: text~^Error: env required\ndo: inject\nonce: session\n---\n${body}\n`, "v.md", "project");
    if ("message" in parsed) throw new Error(parsed.message);
    const r: Reflex = { ...parsed, state: "active" };
    const out: FireVerdict[] = [];
    replay(
      [
        {
          session: "s1",
          cwd: "/repo",
          start: 0,
          rows: [
            { ts: 0, kind: "tool", tool: "bash", command: fail, args: ["command"], call: "c1" },
            { ts: 1, kind: "result", tool: "bash", error: true, text: "Error: env required for tests", call: "c1" },
            { ts: 2, kind: "tool", tool: "bash", command: next, args: ["command"], call: "c2" },
            { ts: 3, kind: "result", tool: "bash", error: !nextOk, text: nextOk ? "ok" : "Error: env required still", call: "c2" },
          ],
        },
      ],
      [r],
      new Set([r]),
      () => 1,
      { fire: (_r2, v) => out.push(v), error: () => { } },
    );
    return out;
  };

  test("a value change is judged: added unit run, removed unit gone (#87)", () => {
    const body = "This error was resolved by adding `--env prod` and removing `--env dev`.";
    expect(judged(body, "node test.cjs --env dev", "node test.cjs --env prod", true)).toEqual(["helpful"]);
    expect(judged(body, "node test.cjs --env dev", "node test.cjs --env prod", false)).toEqual(["wrong"]);
  });

  test("a removed unit in '=' spelling still run in the space spelling is not removal: neutral (#87)", () => {
    expect(judged("This error was resolved by removing `--env=test`.", "node test.cjs --env=test", "node test.cjs --env test", true)).toEqual(["neutral"]);
  });

  test("a removed unit is gone when only its value word survives under another flag: judged (#87)", () => {
    expect(judged("This error was resolved by removing `--env dev`.", "node test.cjs --env dev", "node test.cjs -k dev", true)).toEqual(["helpful"]);
  });

  test("a next call without a command is unjudgeable: neutral", () => {
    const out: FireVerdict[] = [];
    const rows: LogRow[] = [
      { ts: 0, kind: "tool", tool: "bash", command: "node test.cjs", args: ["command"], call: "c1" },
      { ts: 1, kind: "result", tool: "bash", error: true, text: "Error: env required for tests", call: "c1" },
      { ts: 2, kind: "tool", tool: "bash", args: ["command"], call: "c2" }, // legacy row: no command
      { ts: 3, kind: "result", tool: "bash", error: false, text: "ok", call: "c2" },
    ];
    replay([{ session: "s1", cwd: "/repo", start: 0, rows }], [flagRule], new Set([flagRule]), () => 1, { fire: (_r, v) => out.push(v), error: () => { } });
    expect(out).toEqual(["neutral"]);
  });
});

describe("replay: key-delta verdicts unchanged beside #74", () => {
  const parsed = parseReflex("---\non: result\nmatch: text~^Error: name required\ndo: inject\nonce: session\n---\nThis error was resolved by adding `env`.\n", "k.md", "project");
  if ("message" in parsed) throw new Error(parsed.message);
  const keyRule: Reflex = { ...parsed, state: "active" };
  const verdicts = (failArgs: string[], nextArgs: string[], nextOk: boolean): FireVerdict[] => {
    const out: FireVerdict[] = [];
    replay(
      [
        {
          session: "s1",
          cwd: "/repo",
          start: 0,
          rows: [
            { ts: 0, kind: "tool", tool: "bash", command: "node test.cjs", args: failArgs, call: "c1" },
            { ts: 1, kind: "result", tool: "bash", error: true, text: "Error: name required by service", call: "c1" },
            { ts: 2, kind: "tool", tool: "bash", command: "node test.cjs", args: nextArgs, call: "c2" },
            { ts: 3, kind: "result", tool: "bash", error: !nextOk, text: nextOk ? "ok" : "Error: name required still", call: "c2" },
          ],
        },
      ],
      [keyRule],
      new Set([keyRule]),
      () => 1,
      { fire: (_r, v) => out.push(v), error: () => { } },
    );
    return out;
  };

  test("the next call carrying the added key and passing is helpful", () => {
    expect(verdicts(["command"], ["command", "env"], true)).toEqual(["helpful"]);
  });

  test("the next call without the added key is neutral", () => {
    expect(verdicts(["command"], ["command"], true)).toEqual(["neutral"]);
  });
});

test("procedure context does not hide adoption of the independently demonstrated stage (#59)", () => {
  const procedure = {
    ...rule,
    body: "Last time this error was fixed by: npm run codegen\nRecovery procedure: `npm run codegen`, then `npm run init config --profile test`",
  };
  const out: FireVerdict[] = [];
  replay([session({ ts: 2, kind: "tool", tool: "bash", command: "npm run codegen" })], [procedure], new Set(), () => 1,
    { fire: (_r, v) => out.push(v), error: () => { } });
  expect(out).toEqual(["helpful"]);
});

describe("replay: recovery procedures require every stage in order (#59)", () => {
  const procedure = { ...rule, body: "Last time this error was fixed by: `python generate.py`, then `python configure.py`" };
  const judge = (steps: { command: string; error?: boolean }[]): FireVerdict[] => {
    const history = session({ ts: 2, kind: "tool", tool: "bash", command: "" });
    history.rows = history.rows.slice(0, 2);
    for (const [i, step] of steps.entries()) {
      const call = `step${i}`;
      history.rows.push({ ts: 2 + i * 2, kind: "tool", tool: "bash", command: step.command, call });
      if (step.error !== undefined) history.rows.push({ ts: 3 + i * 2, kind: "result", tool: "bash", error: step.error, text: step.error ? "Error: setup failed" : "ok", call });
    }
    const out: FireVerdict[] = [];
    replay([history], [procedure], new Set(), () => 1, { fire: (_r, v) => out.push(v), error: () => { } });
    return out;
  };

  test("all suggested stages succeeding in order is helpful", () => {
    expect(judge([{ command: "python generate.py", error: false }, { command: "python configure.py", error: false }])).toEqual(["helpful"]);
  });

  test("a missing final stage is neutral", () => {
    expect(judge([{ command: "python generate.py", error: false }])).toEqual(["neutral"]);
  });

  test("a missing first stage is neutral", () => {
    expect(judge([{ command: "python configure.py", error: false }])).toEqual(["neutral"]);
  });

  test("reversed stages are neutral", () => {
    expect(judge([{ command: "python configure.py", error: false }, { command: "python generate.py", error: false }])).toEqual(["neutral"]);
  });

  test("a failing first suggested stage is wrong", () => {
    expect(judge([{ command: "python generate.py", error: true }])).toEqual(["wrong"]);
  });

  test("a failing later suggested stage is wrong", () => {
    expect(judge([{ command: "python generate.py", error: false }, { command: "python configure.py", error: true }])).toEqual(["wrong"]);
  });

  test("a stage without its correlated result is neutral", () => {
    expect(judge([{ command: "python generate.py" }, { command: "python configure.py", error: false }])).toEqual(["neutral"]);
  });

  test("unrelated calls do not count as a suggested stage", () => {
    expect(judge([{ command: "python unrelated.py", error: false }, { command: "python configure.py", error: false }])).toEqual(["neutral"]);
  });

  test("unrelated calls between successful stages do not break the order", () => {
    expect(judge([{ command: "python generate.py", error: false }, { command: "python unrelated.py", error: false }, { command: "python configure.py", error: false }])).toEqual(["helpful"]);
  });

  test("a successful repeat of an already satisfied stage is skipped", () => {
    expect(judge([{ command: "python generate.py", error: false }, { command: "python generate.py", error: false }, { command: "python configure.py", error: false }])).toEqual(["helpful"]);
  });

  test("repeating the first stage without the final stage stays neutral", () => {
    expect(judge([{ command: "python generate.py", error: false }, { command: "python generate.py", error: false }])).toEqual(["neutral"]);
  });

  test("a failing repeat of an already satisfied stage is wrong", () => {
    expect(judge([{ command: "python generate.py", error: false }, { command: "python generate.py", error: true }])).toEqual(["wrong"]);
  });

  test("an out-of-order first stage is not skipped before a later ordered chain", () => {
    expect(judge([{ command: "python configure.py", error: false }, { command: "python generate.py", error: false }, { command: "python configure.py", error: false }])).toEqual(["neutral"]);
  });

  test("a final stage beyond the existing lookahead is not credited", () => {
    expect(judge([
      { command: "python generate.py", error: false },
      ...Array.from({ length: 19 }, () => ({ command: "python unrelated.py", error: false })),
      { command: "python configure.py", error: false },
    ])).toEqual(["neutral"]);
  });
});
