import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { evaluate } from "../../src/core/evaluate.ts";
import { parseReflex } from "../../src/core/parse.ts";
import { DEFAULT_CONFIG, type Reflex } from "../../src/types.ts";

const packs = join(import.meta.dir, "../../packs");

function load(rel: string): Reflex {
  const path = join(packs, rel);
  const parsed = parseReflex(readFileSync(path, "utf8"), path, "pack");
  if ("message" in parsed) throw new Error(`${rel}: ${parsed.message}`);
  return parsed;
}

const blockPip = load("python-uv/block-pip.md");
const runViaUv = load("python-uv/run-via-uv.md");
const pnpmOnly = load("node-pnpm/pnpm-only.md");
const rules = [blockPip, runViaUv, pnpmOnly];

function fired(command: string): string[] {
  return evaluate(rules, { event: "tool", fields: { command } }, DEFAULT_CONFIG).fired.map((f) => f.reflex.id);
}

describe("shipped command packs", () => {
  test("keeps when predicates, actions, and tool/command matching", () => {
    expect(blockPip).toMatchObject({
      on: "tool",
      do: "block",
      when: [{ kind: "has", file: "pyproject.toml" }],
      match: { field: "command" },
    });
    expect(runViaUv).toMatchObject({
      on: "tool",
      do: "inject",
      when: [{ kind: "has", file: "pyproject.toml" }],
      match: { field: "command" },
    });
    expect(pnpmOnly).toMatchObject({
      on: "tool",
      do: "block",
      when: [{ kind: "has", file: "package.json" }],
      match: { field: "command" },
    });
    if (blockPip.match.kind !== "regex" || runViaUv.match.kind !== "regex") throw new Error("shipped packs must remain deterministic");
    expect(blockPip.match.regex.flags).toContain("i");
    expect(runViaUv.match.regex.flags).not.toContain("m");
  });

  test("fires for pip/python/npm variants at start and after command separators", () => {
    const rows: [string, string[]][] = [
      ["pip install x", ["block-pip"]],
      ["pip3 install x", ["block-pip"]],
      ["PiP iNsTaLl x", ["block-pip"]],
      ["PIP3 INSTALL x", ["block-pip"]],
      ["python -m pip install x", ["block-pip", "run-via-uv"]],
      ["python3 -m pip install x", ["block-pip", "run-via-uv"]],
      ["PYTHON -M PIP INSTALL x", ["block-pip", "run-via-uv"]],
      ["PYTHON3 -m pip install x", ["block-pip", "run-via-uv"]],
      ["cd a && pip install x", ["block-pip"]],
      ["cd a && pip3 install x", ["block-pip"]],
      ["cd a&&python -m pip install x", ["block-pip", "run-via-uv"]],
      ["cd a && python3 -m pip install x", ["block-pip", "run-via-uv"]],
      ["cd a; pip install x", ["block-pip"]],
      ["cd a || pip3 install x", ["block-pip"]],
      ["cd a\npip install x", ["block-pip"]],
      ["cd a\r\npython -m pip install x", ["block-pip", "run-via-uv"]],
      ["false | python3 -m pip install x", ["block-pip", "run-via-uv"]],
      ["python app.py", ["run-via-uv"]],
      ["python3 app.py", ["run-via-uv"]],
      ["PYTHON script.py", ["run-via-uv"]],
      ["PYTHON3 script.py", ["run-via-uv"]],
      ["cd a && python app.py", ["run-via-uv"]],
      ["cd a && python3 app.py", ["run-via-uv"]],
      ["cd a; python app.py", ["run-via-uv"]],
      ["cd a || python3 app.py", ["run-via-uv"]],
      ["cd a\npython app.py", ["run-via-uv"]],
      ["npm install", ["pnpm-only"]],
      ["npx eslint", ["pnpm-only"]],
      ["NPM install", ["pnpm-only"]],
      ["NPX eslint .", ["pnpm-only"]],
      ["cd web && npm install", ["pnpm-only"]],
      ["cd web && npx eslint", ["pnpm-only"]],
      ["cd web;npm install", ["pnpm-only"]],
      ["cd web\nnpm install", ["pnpm-only"]],
      ["cd web\r\nNPX cowsay", ["pnpm-only"]],
      ["cd web || npx eslint", ["pnpm-only"]],
      ["false | python3 -m pip install x", ["block-pip", "run-via-uv"]],
      ["cd a & pip install x", ["block-pip"]],
    ];
    for (const [command, ids] of rows) expect(fired(command).sort()).toEqual([...ids].sort());
  });

  test("uv exemption is that command only; block still beats a co-fired inject", () => {
    expect(fired("echo uv && python app.py").sort()).toEqual(["run-via-uv"]);
    expect(fired("python app.py && uv sync").sort()).toEqual(["run-via-uv"]);
    expect(fired("uv run python app.py && python other.py").sort()).toEqual(["run-via-uv"]);
    expect(fired("python app.py && uv run python3 other.py").sort()).toEqual(["run-via-uv"]);

    const both = evaluate(rules, { event: "tool", fields: { command: "cd a && python -m pip install x" } }, DEFAULT_CONFIG);
    expect(both.fired.map((f) => f.reflex.id)).toEqual(["block-pip", "run-via-uv"]);
    expect(both.block?.reflex.id).toBe("block-pip");
    expect(both.inject).toEqual([]);
    expect(both.ask).toBeUndefined();
  });

  test("does not fire for approved uv/pnpm forms or lookalike tokens", () => {
    const quiet = [
      "uv run python app.py",
      "uv run python3 app.py",
      "UV RUN PYTHON app.py",
      "UV RUN Python3 app.py",
      "cd a && uv run python app.py",
      "cd a && uv run python3 script.py",
      "uv pip install x",
      "UV PIP INSTALL x",
      "cd a && uv pip install x",
      "pnpm install",
      "pnpm dlx cowsay",
      "PNPM INSTALL",
      "PNPM DLX cowsay",
      "echo hello",
      "echo pip install x",
      "echo python app.py",
      "echo npm install",
      "grep npm install file",
      "pipx install x",
      "pips install x",
      "notpip install x",
      "pipinstall x",
      "pip uninstall x",
      "pythonista app.py",
      "notpython app.py",
      "mypython app.py",
      "pythonfoo app.py",
      "npmfoo install",
      "npxfoo",
      "notnpm install",
      "my-npm install",
      "pnpm install && echo npm",
    ];
    for (const command of quiet) expect(fired(command)).toEqual([]);
  });

  test("separator regex is not a shell parser", () => {
    // Known misses: assignments, path prefixes, wrappers other than `sudo` (now caught: test/packs/precision.test.ts).
    // A dot is only a word boundary, not version/extension parsing.
    expect(fired("FOO=1 pip install x")).toEqual([]);
    expect(fired("/usr/bin/npm install")).toEqual([]);
    expect(fired("uv run python -m pip install x")).toEqual([]);
  });
});
