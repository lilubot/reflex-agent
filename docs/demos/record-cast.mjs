// Record the README terminal demo as an asciicast v2 file by running the built CLI in an isolated sandbox.
//
//   pnpm build
//   node docs/demos/record-cast.mjs [out.cast]          # default: docs/demos/reflex-demo.cast
//   pnpm dlx svg-term-cli --in docs/demos/reflex-demo.cast --out docs/demos/reflex-demo.svg --window --no-cursor
//
// HOME, USERPROFILE and REFLEX_HOME point into a fresh temp directory, and the sandbox root is shown as `~`,
// so the recording carries no host paths or user names. Timing is synthetic (typed commands, fixed pauses).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "..", "dist", "reflex-cli.js");
const OUT = process.argv[2] ?? join(HERE, "reflex-demo.cast");

const RULE = `---
on: tool
match: cmd "npm" | cmd "npx"
do: block
when: has:package.json
---
This repository uses pnpm. Run the same command with \`pnpm\`.
`;

const root = mkdtempSync(join(tmpdir(), "reflex-demo-"));
const app = join(root, "app");
const home = join(root, ".reflex");
const env = { ...process.env, HOME: root, USERPROFILE: root, REFLEX_HOME: home, NO_COLOR: "1" };
const neutral = (text) => text.split(root).join("~").replace(/\\/g, "/").replace(/\r?\n/g, "\r\n");

const events = [];
let t = 0.5;
const emit = (text, delay = 0) => { t += delay; events.push([Number(t.toFixed(3)), "o", text]); };
const PROMPT = "\x1b[1;32m~/app\x1b[0m $ ";

function type(command) {
  emit(PROMPT, 0.2);
  for (const ch of command) emit(ch, 0.035);
  emit("\r\n", 0.25);
}
function reflex(display, args) {
  type(`reflex ${display ?? args.join(" ")}`);
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: app, env, encoding: "utf8", windowsHide: true });
  if (r.error) throw r.error;
  emit(neutral(r.stdout + r.stderr), 0.3);
  t += 1.4;
}
const clear = () => emit("\x1b[2J\x1b[H", 1.2);

try {
  mkdirSync(join(app, ".reflex"), { recursive: true });
  writeFileSync(join(app, "package.json"), '{ "name": "app" }\n');
  writeFileSync(join(app, ".reflex", "use-pnpm.md"), RULE);

  emit("\x1b[2m# A Reflex rule is a plain Markdown file.\x1b[0m\r\n", 0);
  type("cat .reflex/use-pnpm.md");
  emit(neutral(readFileSync(join(app, ".reflex", "use-pnpm.md"), "utf8")), 0.3);
  t += 1.6;
  reflex(null, ["trust", ".", "--yes"]);
  reflex(`trace --event tool --tool bash --command "npm install" --dir .`, ["trace", "--event", "tool", "--tool", "bash", "--command", "npm install", "--dir", "."]);
  reflex(`trace --event tool --tool bash --command "pnpm install" --dir .`, ["trace", "--event", "tool", "--tool", "bash", "--command", "pnpm install", "--dir", "."]);
  clear();
  emit("\x1b[2m# Flows are verified state machines; packs ship them.\x1b[0m\r\n", 0);
  reflex(null, ["add", "verify-latch", "--yes"]);
  reflex("flow graph ~/.reflex/packs/verify-latch/verify-latch.md", ["flow", "graph", join(home, "packs", "verify-latch", "verify-latch.md")]);
  reflex(null, ["check", "."]);
  emit(PROMPT, 0.2);
  t += 2;
  emit("", 0);

  const header = { version: 2, width: 84, height: 22, env: { SHELL: "/bin/sh", TERM: "xterm-256color" } };
  writeFileSync(OUT, [header, ...events].map((e) => JSON.stringify(e)).join("\n") + "\n");
  console.log(`wrote ${OUT} (${events.length} events, ${t.toFixed(1)}s)`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
