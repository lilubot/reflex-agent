import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { classifyPrompt } from "../../scripts/compile-skill.ts";
import { generatedFiles, lintText, tapLiterals, testPipelines } from "../../scripts/cc-skill-lint.ts";

describe("cc-skill-lint", () => {
 test("finds the pipelines and the TAP lines a skill names", () => {
  const skill = "run `x`\nnode --test packages/$P/test/*.test.js 2>&1 | grep -E '^# (pass|fail)'\nnpm test 2>&1 | grep -E \"^# (pass|fail)\" | tee /dev/stderr | grep -qx \"# fail 0\" && git add -A\nSuccess: `# pass N` and `# fail 0`";
  expect(testPipelines(skill).map((p) => p.runner)).toEqual(["node --test", "npm test"]);
  expect(tapLiterals(skill)).toEqual(["# fail 0", "# pass N"]);
 });
 test("a grep on the spec reporter's summary can never match its `# pass` lines", () => {
  const skill = "node --test --test-reporter=spec test/*.test.js 2>&1 | grep -E '^# (pass|fail)'\nSuccess: `# fail 0`";
  const problems = lintText(skill);
  expect(problems).toEqual([expect.stringContaining("prints nothing"), expect.stringContaining("does not print it")]);
 });
 test("TAP asked for explicitly, or the exit status alone, is clean", () => {
  expect(lintText("node --test --test-reporter=tap test/*.test.js 2>&1 | grep -E '^# (pass|fail)'\nSuccess: `# pass N` and `# fail 0`")).toEqual([]);
  expect(lintText("node --test test/*.test.js\nIt must exit 0.")).toEqual([]);
 });

 const lintCrlf = async (tty: boolean) => {
  const dir = mkdtempSync(join(tmpdir(), "cc-lint-crlf-"));
  try {
   const skill = join(dir, "task", "critic");
   mkdirSync(skill, { recursive: true });
   writeFileSync(join(skill, "SKILL.md"), [
    "node --test --test-reporter=spec test/*.test.js | grep -E '^# (pass|fail)'",
    'Run `node --test "packages/demo/test/"`.',
    "",
   ].join("\r\n"));
   const cmd = [process.execPath, resolve(import.meta.dir, "../../scripts/cc-skill-lint.ts"), dir];
   const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", TERM: "dumb" };
   let output = "";
   if (tty) {
    const drained = Promise.withResolvers<void>();
    const child = Bun.spawn(cmd, {
     cwd: dir, env,
     terminal: {
      data: (_terminal, data) => { output += new TextDecoder().decode(data); },
      exit: () => drained.resolve(),
     },
    });
    try {
     expect(await child.exited).toBe(1);
     await drained.promise;
    } finally {
     child.terminal?.close();
    }
   } else {
    const child = Bun.spawnSync(cmd, { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toBe("");
    output = child.stdout.toString();
   }
   expect(output.replaceAll("\r\n", "\n").trimEnd().split("\n")).toEqual([
    expect.stringMatching(/^task\/critic\/SKILL\.md: .* prints nothing on node /),
    expect.stringContaining("task/critic/SKILL.md: `node --test packages/demo/test/` hands the runner a directory"),
    expect.stringMatching(/^2 problem\(s\) on node v/),
   ]);
  } finally {
   rmSync(dir, { recursive: true, force: true });
  }
 };
 test("non-TTY CLI stdout includes the findings from a CRLF skill with normalized paths", () => lintCrlf(false));
 test("CLI exits 64 with usage when <dir> is omitted", () => {
  const child = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../../scripts/cc-skill-lint.ts")], { stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(64);
  expect(child.stderr.toString()).toContain("usage: cc-skill-lint <dir>");
 });
 test.skipIf(process.platform === "win32")("TTY CLI stdout includes the same CRLF findings", () => lintCrlf(true));
 test("watch-mode runners report a lint problem without starting a watcher", () => {
  for (const skill of [
   "Run `node --test --watch test/a.test.js`.",
   "node --watch --test test/a.test.js | grep pass",
   "node --test --watch-path=test test/a.test.js\nSuccess: `# fail 0`",
  ]) {
   expect(lintText(skill)).toEqual([expect.stringContaining("watch mode")]);
  }
  expect(lintText("Success: `# fail 0`", "node --test --watch test/a.test.js")).toEqual([
   expect.stringContaining("watch mode"),
  ]);
 });
 test("only recognized reporter options and grep output filters are authorized to run", () => {
  for (const runner of [
   "node --test --import=./not-a-probe.mjs",
   "node --test --test-reporter=./not-a-probe.mjs",
   "node --test --reflex-invalid-option",
   "node --test --test-timeout",
  ]) {
   expect(lintText("Success: `# fail 0`", runner)).toEqual([
    expect.stringContaining("unsupported runner options for a synthetic probe"),
   ]);
  }
  expect(lintText("node --test | grep -f patterns.txt")).toEqual([
   expect.stringContaining("unsupported grep options for a synthetic probe"),
  ]);
 });
 test("a flow's marker is checked against the runner of the skill it came from", () => {
  const flow = "ok: command~\\bgit\\s+commit\\b, text~# fail 0 => s1=no";
  expect(lintText(flow, "node --test --test-reporter=spec t.js | grep pass")).toHaveLength(1);
  expect(lintText(flow, "node --test --test-reporter=tap t.js | grep pass")).toEqual([]);
 });
 test("a directory handed to `node --test` is a problem on any host: Node 22 exits 1 on it", () => {
  expect(lintText('node --test "packages/$P/test/" >/dev/null 2>&1 && echo ok')).toHaveLength(1);
  expect(lintText("Run `git status --short` and `node --test packages/<pkg>/test/` to find the cause.")).toHaveLength(1);
  expect(lintText('node --test "packages/$P"/test/*.test.js >/dev/null 2>&1 && echo ok')).toEqual([]);
 });
 test("classifyPrompt tells the model never to key a check on a default human-readable summary", () => {
  expect(classifyPrompt("n", "d", [])).toContain("--test-reporter=tap");
 });
 // On the host's Node this is the check that was missing: no generated skill or flow may rely on a default reporter.
 test("every generated critic skill and its flows hold on this Node", () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-lint-gen-"));
  try {
   const criticDir = join(dir, "sample-task", "critic");
   mkdirSync(join(criticDir, "compiled"), { recursive: true });
   mkdirSync(join(criticDir, "tuned"), { recursive: true });
   writeFileSync(join(criticDir, "SKILL.md"), "Run `node --test --test-reporter=tap test/a.test.js | grep -E '^# (pass|fail)'`.\nSuccess: `# pass N` and `# fail 0`.\n");
   writeFileSync(join(criticDir, "compiled", "flow.md"), "---\nflow: 1\n---\n## step\nok: command~node --test, text~# fail 0 => s=done\n");
   writeFileSync(join(criticDir, "tuned", "flow.md"), "---\nflow: 1\n---\n## step\nok: command~node --test, text~# fail 0 => s=done\n");
   const files = generatedFiles(dir);
   expect(files).toHaveLength(3);
   const problems = files.flatMap(({ file, skill }) => lintText(readFileSync(file, "utf8"), readFileSync(skill, "utf8")).map((p) => `${relative(dir, file).replaceAll("\\", "/")}: ${p}`));
   expect(problems).toEqual([]);
  } finally {
   rmSync(dir, { recursive: true, force: true });
  }
 }, 120_000);
 test("Tier 5 (B3): standalone node --test --test-reporter=tap without | grep satisfies TAP literal checks", () => {
  const skill = "---\nname: tap-standalone\ndescription: Run node test with TAP.\n---\n\n1. Run `node --test --test-reporter=tap test/a.test.js` and check for `# pass N` and `# fail 0`.\n";
  expect(lintText(skill, skill)).toEqual([]);
  const withoutTap = "---\nname: no-tap\ndescription: Run node test.\n---\n\n1. Run `node --test --test-reporter=spec test/a.test.js` and check for `# pass N` and `# fail 0`.\n";
  expect(lintText(withoutTap, withoutTap).length).toBeGreaterThanOrEqual(2);
 });
 test("Tier 5 (R2-3): shell-quotes flag tokens with spaces/special chars in runnerOf (e.g. --test-name-pattern=\"foo bar\")", () => {
  const eqQuoted = "---\nname: tap-pattern-eq\ndescription: Run filtered node test with TAP.\n---\n\n1. Run `node --test --test-reporter=tap --test-name-pattern=\"foo bar\" test/a.test.js` and check for `# pass N` and `# fail 0`.\n";
  expect(lintText(eqQuoted, eqQuoted)).toEqual([]);
  const spQuoted = "---\nname: tap-pattern-sp\ndescription: Run filtered node test with TAP.\n---\n\n1. Run `node --test --test-reporter=tap --test-name-pattern \"foo bar\" test/a.test.js` and check for `# pass N` and `# fail 0`.\n";
  expect(lintText(spQuoted, spQuoted)).toEqual([]);
 });
 test("Tier 5 (Gap 3): preserves spaced Node/test value flags and handles empty --test-name-pattern=\"\"", () => {
  for (const cmd of [
   "node --test --test-reporter=tap --test-timeout 5000 test/a.test.js",
   "node --test --test-reporter=tap --test-shard 1/2 test/a.test.js",
   "node --test --test-reporter=tap --conditions development test/a.test.js",
   "node --test --test-reporter=tap -C development test/a.test.js",
   "node --test --test-reporter=tap --test-concurrency 1 test/a.test.js",
   'node --test --test-reporter=tap --test-name-pattern="" test/a.test.js',
   "node --test --test-reporter=tap --test-name-pattern '' test/a.test.js",
   'node --test --test-reporter=tap --test-skip-pattern="" test/a.test.js',
  ]) {
   const skill = `---\nname: gap3\ndescription: Gap 3.\n---\n\n1. Run \`${cmd}\` and check \`# pass N\` and \`# fail 0\`.\n`;
   expect(lintText(skill, skill)).toEqual([]);
  }
 });
});
