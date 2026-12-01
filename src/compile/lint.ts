// Deterministic lint for generated skills and flows: a check may not depend on a test runner's
// default human-readable summary. It finds `node --test` / `npm test` pipelines into grep and the TAP summary lines
// (`# pass N`, `# fail 0`) a skill or flow says must appear, runs the runner on the current Node, and reports what
// can never match. No model.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

/** Words of a shell line outside quotes: `|`, `&&`, `;` and `||` come back as their own words. */
function shellWords(line: string): string[] {
 const out: string[] = [];
 let cur = "", quote = "", has = false;
 const flush = () => { if (has) out.push(cur); cur = ""; has = false; };
 for (let i = 0; i < line.length; i++) {
  const c = line[i]!;
  if (quote) { if (c === quote) quote = ""; else cur += c; continue; }
  if (c === "'" || c === '"') { quote = c; has = true; continue; }
  if (/\s/.test(c)) { flush(); continue; }
  if (c === "|" || c === ";" || c === "&") {
   flush();
   const two = line.slice(i, i + 2);
   if (two === "||" || two === "&&") { out.push(two); i++; } else out.push(c);
   continue;
  }
  cur += c; has = true;
 }
 flush();
 return out;
}

function shellQuote(w: string): string {
 return /^[A-Za-z0-9_=.,:/@-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`;
}

const VALUE_FLAG_RE = /^(?:--test-(?:reporter(?:-destination)?|name-pattern|skip-pattern|concurrency|timeout|shard|global-setup)|--(?:import|require|env-file|conditions|loader)|-[rC])$/;
const EMPTY_PATTERN_FLAG_RE = /^--test-(?:name-pattern|skip-pattern)=$/;
const PATTERN_FLAG_RE = /^--test-(?:name-pattern|skip-pattern)$/;
const WATCH_FLAG_RE = /^--watch(?:-path|-preserve-output|-kill-signal)?(?:=|$)/;
const PROBE_TIMEOUT_MS = 5_000;

/** A runner reduced to its flags, with no positional paths from the skill. */
function runnerOf(words: string[]): string[] | null {
 const i = words.findIndex((w, k) => (w === "npm" && (words[k + 1] === "test" || (words[k + 1] === "run" && words[k + 2] === "test"))) || (w === "node" && words.slice(k + 1).includes("--test")));
 if (i < 0) return null;
 if (words[i] === "npm") return ["npm", "test"];
 const flags: string[] = [];
 for (const w of words.slice(i + 1)) {
  if (/^[0-9]*>/.test(w) || w === "2>&1") continue;
  if (EMPTY_PATTERN_FLAG_RE.test(w)) continue;
  if (w.startsWith("-")) flags.push(w);
  else if (VALUE_FLAG_RE.test(flags.at(-1) ?? "")) {
   if (w === "" && PATTERN_FLAG_RE.test(flags.at(-1) ?? "")) flags.pop();
   else flags.push(w);
  }
 }
 return ["node", ...flags];
}

function pipelines(text: string): { runner: string[]; grep: string[] }[] {
 const norm = text.replace(/\r\n/g, "\n");
 const out: { runner: string[]; grep: string[] }[] = [];
 for (const line of norm.split("\n")) {
  if (!/\btest\b/.test(line) || !line.includes("grep")) continue;
  const words = shellWords(line);
  for (let i = 1; i < words.length; i++) {
   if (words[i] !== "|" || words[i + 1] !== "grep") continue;
   let from = i;
   while (from > 0 && !["|", "&&", "||", ";"].includes(words[from - 1]!)) from--;
   const runner = runnerOf(words.slice(from, i));
   let to = i + 1;
   while (to < words.length && !["|", "&&", "||", ";", "&"].includes(words[to]!)) to++;
   if (runner) out.push({ runner, grep: words.slice(i + 2, to) });
  }
 }
 return out;
}

const shellCommand = (words: string[]) => words.map(shellQuote).join(" ");

/** Every `<test runner> | grep …` in the text: the runner and the grep stage, as shell. */
export function testPipelines(text: string): { runner: string; grep: string }[] {
 return pipelines(text).map(({ runner, grep }) => ({
  runner: shellCommand(runner),
  grep: ["grep", ...grep].map((w) => `'${w.replace(/'/g, "'\\''")}'`).join(" "),
 }));
}

/** Every `node --test` / `npm test` runner invocation in the text, from pipelines or standalone segments. */
function testRunners(text: string): string[][] {
 const norm = text.replace(/\r\n/g, "\n");
 const out = new Map(pipelines(norm).map(({ runner }) => [shellCommand(runner), runner]));
 for (const line of norm.split("\n")) {
  if (!/\btest\b/.test(line)) continue;
  const words = shellWords(line.replace(/`/g, " ; "));
  let start = 0;
  for (let i = 0; i <= words.length; i++) {
   if (i < words.length && !["|", "&&", "||", ";", "&"].includes(words[i]!)) continue;
   const r = runnerOf(words.slice(start, i));
   if (r) out.set(shellCommand(r), r);
   start = i + 1;
  }
 }
 return [...out.values()];
}

/** TAP summary lines a text names as required: `# pass N`, `# fail 0`, a bare `# pass`. N stands for any number. */
export function tapLiterals(text: string): string[] {
 const norm = text.replace(/\r\n/g, "\n");
 return [...new Set([...norm.matchAll(/# (?:tests|suites|pass|fail|cancelled|skipped|todo)\b(?: (?:N|\d+)\b)?/g)].map((m) => m[0]))];
}

// Only runtime-built reporters and inert flags are authorized on the synthetic project.
const PROBE_VALUE_FLAGS: Record<string, RegExp> = {
 "--test-reporter": /^(?:tap|spec|dot|junit|lcov)$/,
 "--test-name-pattern": /^[^\0]*$/,
 "--test-skip-pattern": /^[^\0]*$/,
 "--test-concurrency": /^\d+$/,
 "--test-timeout": /^[1-9]\d*$/,
 "--test-shard": /^[1-9]\d*\/[1-9]\d*$/,
 "--conditions": /^[\w.-]+$/,
 "-C": /^[\w.-]+$/,
};

function authorizedRunner(words: string[]): string[] | undefined {
 if (words.join(" ") === "npm test") return words;
 if (words[0] !== "node") return undefined;
 const out = ["node"];
 for (let i = 1; i < words.length; i++) {
  const word = words[i]!;
  if (word === "--test") { out.push(word); continue; }
  const eq = word.indexOf("=");
  const key = eq < 0 ? word : word.slice(0, eq);
  const value = eq < 0 ? words[++i] : word.slice(eq + 1);
  if (value === undefined || !Object.hasOwn(PROBE_VALUE_FLAGS, key) || !PROBE_VALUE_FLAGS[key]!.test(value)) return undefined;
  out.push(`${key === "-C" ? "--conditions" : key}=${value}`);
 }
 return out.includes("--test") ? out : undefined;
}

/** A filter may read the synthetic runner's output from stdin, never filenames. */
function authorizedGrep(words: string[]): boolean {
 if (words.some((word) => word.includes("\0"))) return false;
 let n = 0;
 while (n < words.length && /^(?:-[EFGPinoxqsvwbc]+|-[ABCm]\d+)$/.test(words[n]!)) n++;
 if (/^-[ABCm]$/.test(words[n] ?? "") && /^\d+$/.test(words[n + 1] ?? "")) n += 2;
 if (words[n] === "-e" || words[n] === "--") return n + 2 === words.length;
 return n + 1 === words.length && !words[n]!.startsWith("-");
}

let projects: { ok: string; bad: string; shell: string; path: string } | undefined;
/** The Node the checks run on (`node` on PATH: what an agent's runs use), not the runtime executing this script. */
export const nodeVersion = (): string => spawnSync("node", ["--version"], { encoding: "utf8", windowsHide: true }).stdout.trim();
const cache = new Map<string, string>();
function runnerOutput(words: string[], grep?: string[]): string {
 const runner = shellCommand(words);
 const cmd = `${runner} 2>&1${grep ? ` | ${shellCommand(["grep", ...grep])}` : ""}`;
 if (cache.has(cmd)) return cache.get(cmd)!;
 if (!projects) {
  let shell = "sh";
  let path = process.env.PATH ?? "";
  if (process.platform === "win32") {
   const git = spawnSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true });
   if (git.status !== 0 || !git.stdout.trim()) throw new Error("cc-skill-lint: Git for Windows is required to probe shell pipelines");
   shell = resolve(git.stdout.trim(), "../../../usr/bin/sh.exe");
   // Git's sh does not put its own usr\bin (grep) on PATH; a non-login `sh -c` sees only the caller's PATH.
   path = `${path}${delimiter}${dirname(shell)}`;
  }
  const root = mkdtempSync(join(tmpdir(), "cc-skill-lint-"));
  const make = (name: string, body: string) => {
   mkdirSync(join(root, name, "test"), { recursive: true });
   writeFileSync(join(root, name, "package.json"), JSON.stringify({ type: "module", scripts: { test: "node --test" } }));
   writeFileSync(join(root, name, "test/t.test.js"), `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("t", () => { ${body} });\n`);
   return join(root, name);
  };
  projects = { ok: make("ok", "assert.ok(true);"), bad: make("bad", "assert.equal(1, 2);"), shell, path };
  process.on("exit", () => rmSync(root, { recursive: true, force: true }));
 }
 const env = { PATH: projects.path, HOME: projects.ok, NO_COLOR: "1", SystemRoot: process.env.SystemRoot };
 const out = [projects.ok, projects.bad].map((cwd) => {
  const result = spawnSync(projects!.shell, ["-c", cmd], {
   cwd, encoding: "utf8", env, windowsHide: true, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL",
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
   throw new Error(`cc-skill-lint: cannot probe ${runner}: timed out after ${PROBE_TIMEOUT_MS} ms`);
  }
  if (result.error || result.signal || result.status === null || result.status > 1) {
   throw new Error(`cc-skill-lint: cannot probe ${runner}: ${result.error?.message || result.stderr || result.stdout || result.signal || result.status}`);
  }
  return result.stdout;
 }).join("\n");
 cache.set(cmd, out);
 return out;
}

/**
 * What in `text` can never hold on this Node: a grep after a test runner that matches nothing, a required TAP line the
 * runner does not print. `runnersFrom` is the skill a flow was compiled from, which names the runner a flow's markers
 * come from (default: `node --test`, what `npm test` runs in every task).
 */
export function lintText(text: string, runnersFrom = text): string[] {
 const norm = text.replace(/\r\n/g, "\n");
 const normFrom = runnersFrom.replace(/\r\n/g, "\n");
 const problems: string[] = [];
 const watchRunners = new Set<string>();
 const rejectWatch = (words: string[]): boolean => {
  if (words[0] !== "node" || !words.slice(1).some((word) => WATCH_FLAG_RE.test(word))) return false;
  const runner = shellCommand(words);
  if (!watchRunners.has(runner)) {
   watchRunners.add(runner);
   problems.push(`\`${runner}\` uses watch mode; remove the watch flags so the test runner exits`);
  }
  return true;
 };
 const rejected = new Set<string>();
 const probe = (words: string[], grep?: string[]): string | undefined => {
  if (rejectWatch(words)) return undefined;
  const runner = shellCommand(words);
  const authorized = authorizedRunner(words);
  if (!authorized) {
   if (!rejected.has(runner)) {
    rejected.add(runner);
    problems.push(`\`${runner}\`: unsupported runner options for a synthetic probe`);
   }
   return undefined;
  }
  if (grep && !authorizedGrep(grep)) {
   problems.push(`\`${runner} | ${shellCommand(["grep", ...grep])}\`: unsupported grep options for a synthetic probe`);
   return undefined;
  }
  return runnerOutput(authorized, grep);
 };
 if (norm.includes("--watch")) testRunners(norm).forEach(rejectWatch);
 for (const { runner, grep } of pipelines(norm)) {
  if (probe(runner, grep)?.trim() === "") problems.push(`\`${shellCommand(runner)} | grep ${grep.join(" ")}\` prints nothing on node ${nodeVersion()}; ask for \`--test-reporter=tap\` or rely on the exit status`);
 }
 const taps = tapLiterals(norm);
 if (taps.length > 0) {
  const runners = testRunners(normFrom);
  if (runners.length === 0) runners.push(["node", "--test"]);
  const outputs = runners.map((r) => probe(r)).filter((out) => out !== undefined);
  for (const lit of taps) {
   if (outputs.length === 0) break;
   const re = new RegExp(`^${lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\bN\b/, "\\d+")}`, "m");
   if (!outputs.some((o) => re.test(o))) problems.push(`\`${lit}\` is required but \`${runners.map(shellCommand).join("` / `")}\` does not print it on node ${nodeVersion()}; ask for \`--test-reporter=tap\` or rely on the exit status`);
  }
 }
 // ponytail: read from the text, not run: the failure shows only on Node 22, and the lint runs on whatever Node the host has.
 for (const m of norm.matchAll(/\bnode\s[^\n|;&`]*--test\b[^\n|;&`]*/g)) {
  const dir = shellWords(m[0]).find((w) => !w.startsWith("-") && w.endsWith("/"));
  if (dir) problems.push(`\`node --test ${dir}\` hands the runner a directory, which exits 1 on Node 22; name the test files (\`${dir}*.test.js\`)`);
 }
 return problems;
}

export function generatedFiles(lab: string): { file: string; skill: string }[] {
 const out: { file: string; skill: string }[] = [];
 for (const task of readdirSync(lab, { withFileTypes: true })) {
  if (!task.isDirectory() || task.name.startsWith("_")) continue;
  for (const critic of readdirSync(join(lab, task.name), { withFileTypes: true })) {
   if (!critic.isDirectory() || critic.name !== "critic") continue;
   const dir = join(lab, task.name, critic.name);
   const skill = join(dir, "SKILL.md");
   out.push({ file: skill, skill });
   for (const sub of ["compiled", "tuned"]) {
    try { for (const f of readdirSync(join(dir, sub)).filter((f) => f.endsWith(".md")).sort()) out.push({ file: join(dir, sub, f), skill }); } catch { /* no such flow */ }
   }
  }
 }
 return out;
}
