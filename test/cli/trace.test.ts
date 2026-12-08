import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCliMain } from "../../src/cli/main.ts";
import { sha256 } from "../../src/core/index.ts";
import { appendJournal, journalPath, spendKeyOf } from "../../src/hooks/journal.ts";
import { FLOW_TYPE, SPENT_TYPE } from "../../src/runtime/index.ts";
import { skipWithoutBuild } from "../built-artifact.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const BUILT_CLI = join(REPO_ROOT, "dist", "reflex-cli.js");

const temps: string[] = [];

function makeTempDir(prefix = "reflex-cli-trace-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runInProc(
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await runCliMain(argv, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...opts.env },
    stdinIsTTY: false,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

function runBuiltCli(
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  return spawnSync("node", [BUILT_CLI, ...argv], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
    timeout: 15_000,
  });
}

describe("reflex trace CLI", () => {
  test("--help shows usage, flags, and examples (exit 0)", async () => {
    const home = makeTempDir("reflex-home-");
    const res = await runInProc(["trace", "--help"], { env: { REFLEX_HOME: home } });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("reflex trace");
    expect(res.stdout).toContain("--event");
    expect(res.stdout).toContain("--trace");
    expect(res.stdout).toContain("--json");
  });

  test("reports fired rule and all 6 skip reasons (when, unless, shadow, untrusted, holdout, once) plus diagnostics", async () => {
    const home = makeTempDir("reflex-home-");
    const proj = makeTempDir("reflex-proj-");
    mkdirSync(join(proj, ".reflex", "learned"), { recursive: true });

    const activeRule = `---
on: tool
do: block
state: active
match: tool~^bash$,command~git push.*--force
---
Never force-push.
`;
    const shadowRule = `---
on: tool
do: inject
state: shadow
match: tool~^bash$
---
Shadow warning.
`;
    const unlessRule = `---
on: tool
do: inject
state: active
match: tool~^bash$,path_glob:src/**
unless: path~\\.test\\.ts$
---
Skip test files.
`;
    const whenHasRule = `---
on: tool
do: inject
state: active
when: has:Cargo.toml
match: tool~^bash$
---
Needs Cargo.toml.
`;
    const untrustedRule = `---
on: tool
do: inject
state: active
match: tool~^bash$
---
Untrusted project rule.
`;
    const holdoutRule = `---
on: tool
do: inject
state: active
match: tool~^bash$
---
Held out learned rule.
<!-- reflex: learned id=heldout-learned-rule -->
`;
    const onceRule = `---
on: tool
do: inject
state: active
once: session
match: tool~^bash$
---
Fire once per session.
`;
    const redosRule = `---
on: tool
do: inject
match: tool~^bash$,command~(a+)+$
---
Bad regex.
`;

    writeFileSync(join(home, "config.json"), JSON.stringify({ holdout: 0.5 }), "utf8");
    writeFileSync(join(home, "block-force-push.md"), activeRule, "utf8");
    writeFileSync(join(home, "shadow-bash.md"), shadowRule, "utf8");
    writeFileSync(join(home, "unless-test-file.md"), unlessRule, "utf8");
    const oncePath = join(home, "once-session-rule.md");
    writeFileSync(oncePath, onceRule, "utf8");
    writeFileSync(join(home, "redos-rule.md"), redosRule, "utf8");

    const whenHasPath = join(proj, ".reflex", "needs-cargo.md");
    const untrustedPath = join(proj, ".reflex", "untrusted-proj-rule.md");
    const holdoutPath = join(proj, ".reflex", "heldout-learned-rule.md");
    writeFileSync(whenHasPath, whenHasRule, "utf8");
    writeFileSync(untrustedPath, untrustedRule, "utf8");
    writeFileSync(holdoutPath, holdoutRule, "utf8");

    // Trust needs-cargo and heldout-learned-rule in <home>/trust.json, leaving untrusted-proj-rule untrusted.
    const holdoutHash = sha256(holdoutRule);
    const trustMap = {
      hashes: {
        [sha256(whenHasRule)]: "allow",
        [holdoutHash]: "allow",
      },
    };
    writeFileSync(join(home, "trust.json"), JSON.stringify(trustMap), "utf8");

    // Pick deterministic session ID falling in holdout < 0.5 arm, and spend once-session-rule in CC journal.
    let sessionId = "sess-trace-1";
    for (let i = 1; i < 100; i++) {
      const cand = `sess-trace-${i}`;
      const bucket = parseInt(sha256(`${cand}\u0000${holdoutHash}`).slice(0, 8), 16) / 0x1_0000_0000;
      if (bucket < 0.5) {
        sessionId = cand;
        break;
      }
    }
    const jPath = journalPath(home, sessionId, "claude-code");
    appendJournal(jPath, {
      type: "custom",
      customType: SPENT_TYPE,
      data: { key: spendKeyOf({ path: oncePath }) },
    });

    const res = await runInProc(
      [
        "trace",
        "--event",
        "tool",
        "--tool",
        "Bash",
        "--command",
        "git push --force origin main",
        "--path",
        "src/foo.test.ts",
        "--dir",
        proj,
        "--home",
        home,
        "--session",
        sessionId,
        "--json",
      ],
      { cwd: proj, env: { REFLEX_HOME: home } },
    );

    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.errors.length).toBeGreaterThan(0);
    expect(json.verdict.action).toBe("block");

    const byId = new Map<string, { status: string; reason?: string }>(
      json.rules.map((r: { id: string; status: string; reason?: string }) => [r.id, r]),
    );
    expect(byId.get("block-force-push")?.status).toBe("fired");
    expect(byId.get("shadow-bash")?.reason).toBe("shadow");
    expect(byId.get("unless-test-file")?.reason).toBe("unless");
    expect(byId.get("needs-cargo")?.reason).toBe("when");
    expect(byId.get("untrusted-proj-rule")?.reason).toBe("untrusted");
    expect(byId.get("heldout-learned-rule")?.reason).toBe("holdout");
    expect(byId.get("once-session-rule")?.reason).toBe("once");
  });

  test("matches MCP dotpath via --args JSON and replays --trace JSONL transcript", async () => {
    const home = makeTempDir("reflex-home-");
    const work = makeTempDir("reflex-work-");

    writeFileSync(
      join(home, "sql-guard.md"),
      `---
on: tool
do: block
state: active
match: tool~^postgres_query$,args.query~drop\\s+table
---
Never drop tables.
`,
      "utf8",
    );

    const rSingle = await runInProc(
      [
        "trace",
        "--event",
        "tool",
        "--tool",
        "postgres_query",
        "--args",
        '{"query":"drop table users"}',
        "--dir",
        work,
        "--home",
        home,
        "--json",
      ],
      { env: { REFLEX_HOME: home } },
    );
    expect(rSingle.code).toBe(0);
    const jSingle = JSON.parse(rSingle.stdout);
    expect(jSingle.verdict.action).toBe("block");
    expect(jSingle.rules.some((r: { id: string; status: string }) => r.id === "sql-guard" && r.status === "fired")).toBe(true);

    const traceFile = join(work, "transcript.jsonl");
    writeFileSync(
      traceFile,
      [
        JSON.stringify({ event: "prompt", text: "deploy safely" }),
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "postgres_query",
          tool_input: { query: "drop table orders" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const rReplay = await runInProc(
      ["trace", "--trace", traceFile, "--dir", work, "--home", home, "--json"],
      { env: { REFLEX_HOME: home } },
    );
    expect(rReplay.code).toBe(0);
    const jReplay = JSON.parse(rReplay.stdout);
    expect(jReplay.ok).toBe(true);
    expect(jReplay.mode).toBe("replay");
    expect(jReplay.steps.length).toBe(2);
    expect(jReplay.steps[1].fired.some((f: { id: string; do: string }) => f.id === "sql-guard" && f.do === "block")).toBe(true);
  });

  test("invalid flags return exit 2 and missing paths return exit 1", async () => {
    const home = makeTempDir("reflex-home-");
    const work = makeTempDir("reflex-work-");

    expect((await runInProc(["trace", "--event", "bogus"], { env: { REFLEX_HOME: home } })).code).toBe(2);
    expect((await runInProc(["trace", "--args", "{not-json"], { env: { REFLEX_HOME: home } })).code).toBe(2);
    expect((await runInProc(["trace", "--args", "[1,2]"], { env: { REFLEX_HOME: home } })).code).toBe(2);
    expect(
      (await runInProc(["trace", "--event", "prompt", "--dir", join(work, "no-such-dir")], { env: { REFLEX_HOME: home } })).code,
    ).toBe(1);
    expect(
      (await runInProc(["trace", "--trace", join(work, "missing.jsonl")], { env: { REFLEX_HOME: home } })).code,
    ).toBe(1);
  });

  test("built dist/reflex-cli.js subprocess runs trace cleanly", () => {
    if (skipWithoutBuild()) return;
    const home = makeTempDir("reflex-home-");
    const work = makeTempDir("reflex-work-");
    writeFileSync(
      join(home, "prompt-rule.md"),
      `---
on: prompt
do: inject
state: active
match: deploy
---
Check rollout.
`,
      "utf8",
    );

    const proc = runBuiltCli(
      ["trace", "--event", "prompt", "--text", "ready to deploy", "--dir", work, "--home", home, "--json"],
      { env: { REFLEX_HOME: home } },
    );
    expect(proc.status).toBe(0);
    const json = JSON.parse(proc.stdout);
    expect(json.ok).toBe(true);
    expect(json.verdict.action).toBe("inject");
    expect(json.verdict.inject).toContain("user/prompt-rule");
  });

  test("surfaces pack rules and flows gated out by when: has:package.json as skipped(when) without activating them", async () => {
    const home = makeTempDir("reflex-home-");
    const proj = makeTempDir("reflex-proj-");
    const packDir = join(home, "packs", "node-pnpm");
    const badPackDir = join(home, "packs", "broken-pack");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(badPackDir, { recursive: true });

    writeFileSync(
      join(packDir, "pack.json"),
      JSON.stringify({ name: "node-pnpm", version: "0.2.0", description: "pnpm pack", depends: [] }),
      "utf8",
    );
    writeFileSync(
      join(packDir, "pnpm-only.md"),
      `---
on: tool
match: command~(?:^|\\s)(?:npm|npx)(?=\\s|$)
do: block
when: has:package.json
---
Use pnpm instead of npm.
`,
      "utf8",
    );
    writeFileSync(
      join(packDir, "pnpm-flow.md"),
      `---
flow: 1
start: tool command~npm
when: has:package.json
---
## facts
checked: yes

## ok
when: checked=yes
terminal: done
Done.

## run
when: checked=?
act: tool~^bash$,command~pnpm
ok: => checked=yes
Check with pnpm.
`,
      "utf8",
    );

    // Pack with missing dependency must stay excluded (badPacks) even in supplemental scan.
    writeFileSync(
      join(badPackDir, "pack.json"),
      JSON.stringify({ name: "broken-pack", version: "0.1.0", depends: ["missing-dep"] }),
      "utf8",
    );
    writeFileSync(
      join(badPackDir, "bad-when-rule.md"),
      `---
on: tool
match: command~npm
do: block
when: has:package.json
---
Should never surface from invalid pack.
`,
      "utf8",
    );

    const res = await runInProc(
      ["trace", "--event", "tool", "--tool", "bash", "--command", "npm install", "--dir", proj, "--home", home, "--json"],
      { cwd: proj, env: { REFLEX_HOME: home } },
    );
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.verdict.action).toBe("allow");
    expect(json.verdict.flowBlock).toBeUndefined();

    const rule = json.rules.find((r: { scope: string; id: string }) => r.scope === "pack" && r.id === "pnpm-only");
    expect(rule).toBeDefined();
    expect(rule.status).toBe("skipped");
    expect(rule.reason).toBe("when");
    expect(rule.detail).toContain("has:package.json");

    expect(json.rules.some((r: { id: string }) => r.id === "bad-when-rule")).toBe(false);

    const flow = json.flows.find((f: { scope: string; id: string }) => f.scope === "pack" && f.id === "pnpm-flow");
    expect(flow).toBeDefined();
    expect(flow.status).toBe("skipped");
    expect(flow.reason).toBe("when");
    expect(flow.detail).toContain("has:package.json");

    // Same pack rule also surfaces with status=skipped, reason=when in --trace JSONL replay.
    const traceFile = join(proj, "events.jsonl");
    writeFileSync(
      traceFile,
      `${JSON.stringify({ event: "tool", tool: "bash", command: "npm install" })}\n`,
      "utf8",
    );
    const replayRes = await runInProc(
      ["trace", "--trace", traceFile, "--dir", proj, "--home", home, "--json"],
      { cwd: proj, env: { REFLEX_HOME: home } },
    );
    expect(replayRes.code).toBe(0);
    const replayJson = JSON.parse(replayRes.stdout);
    expect(replayJson.steps[0].fired.length).toBe(0);
    const replayRule = replayJson.steps[0].skipped.find((r: { scope: string; id: string }) => r.scope === "pack" && r.id === "pnpm-only");
    expect(replayRule).toBeDefined();
    expect(replayRule.reason).toBe("when");
    expect(replayRule.detail).toContain("has:package.json");
  });

  test("surfaces user rules gated out by non-matching when: remote~ as skipped(when)", async () => {
    const home = makeTempDir("reflex-home-");
    const proj = makeTempDir("reflex-proj-");

    const init = spawnSync("git", ["init"], { cwd: proj, encoding: "utf8" });
    expect(init.status).toBe(0);
    const addRemote = spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/widget.git"], {
      cwd: proj,
      encoding: "utf8",
    });
    expect(addRemote.status).toBe(0);

    writeFileSync(
      join(home, "remote-match.md"),
      `---
on: tool
do: inject
state: active
when: remote~github\\.com/acme/widget$
match: tool~^bash$,command~git push
---
Acme widget push check.
`,
      "utf8",
    );
    writeFileSync(
      join(home, "remote-miss.md"),
      `---
on: tool
do: block
state: active
when: remote~github\\.com/other/repo$
match: tool~^bash$,command~git push
---
Other repo block.
`,
      "utf8",
    );
    writeFileSync(
      join(home, "remote-miss-unmatched.md"),
      `---
on: tool
do: block
state: active
when: remote~github\\.com/other/repo$
match: tool~^edit$
---
Only edits.
`,
      "utf8",
    );

    const res = await runInProc(
      ["trace", "--event", "tool", "--tool", "bash", "--command", "git push", "--dir", proj, "--home", home, "--json"],
      { cwd: proj, env: { REFLEX_HOME: home } },
    );
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.verdict.action).toBe("inject");
    expect(json.verdict.inject).toEqual(["user/remote-match"]);

    const byId = new Map<string, { status: string; reason?: string; detail?: string }>(
      json.rules.map((r: { id: string; status: string; reason?: string; detail?: string }) => [r.id, r]),
    );
    expect(byId.get("remote-match")?.status).toBe("fired");
    expect(byId.get("remote-miss")?.status).toBe("skipped");
    expect(byId.get("remote-miss")?.reason).toBe("when");
    expect(byId.get("remote-miss")?.detail).toContain("remote~");
    expect(byId.get("remote-miss-unmatched")?.status).toBe("missed");
    expect(byId.get("remote-miss-unmatched")?.reason).toBe("no-match");
  });

  test("replayJsonlTrace with --host codex aliases shell, exec_command, and apply_patch in hook_event_name and tool_use rows", async () => {
    const home = makeTempDir("reflex-home-");
    const work = makeTempDir("reflex-work-");

    writeFileSync(
      join(home, "bash-guard.md"),
      `---
on: tool
do: block
state: active
match: tool~^bash$,command~rm -rf
---
Do not run rm -rf.
`,
      "utf8",
    );
    writeFileSync(
      join(home, "edit-guard.md"),
      `---
on: tool
do: inject
state: active
match: tool~^edit$
---
Review patch carefully.
`,
      "utf8",
    );

    const traceFile = join(work, "codex-hooks.jsonl");
    writeFileSync(
      traceFile,
      [
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "shell",
          tool_input: { command: "rm -rf /tmp/foo" },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            id: "msg-1",
            content: [
              {
                type: "tool_use",
                id: "call-2",
                name: "exec_command",
                input: { command: "rm -rf /tmp/bar" },
              },
              {
                type: "tool_use",
                id: "call-3",
                name: "apply_patch",
                input: { file_path: "src/app.ts" },
              },
            ],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const res = await runInProc(
      ["trace", "--trace", traceFile, "--host", "codex", "--dir", work, "--home", home, "--json"],
      { env: { REFLEX_HOME: home } },
    );
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.steps.length).toBe(3);
    expect(json.steps[0].signal.fields.tool).toBe("bash");
    expect(json.steps[0].fired.some((f: { id: string }) => f.id === "bash-guard")).toBe(true);
    expect(json.steps[1].signal.fields.tool).toBe("bash");
    expect(json.steps[1].fired.some((f: { id: string }) => f.id === "bash-guard")).toBe(true);
    expect(json.steps[2].signal.fields.tool).toBe("edit");
    expect(json.steps[2].fired.some((f: { id: string }) => f.id === "edit-guard")).toBe(true);
  });

  test("single-event flow excluded by --kind profile reports status=skipped and reason=profile", async () => {
    const home = makeTempDir("reflex-home-");
    const work = makeTempDir("reflex-work-");
    mkdirSync(join(home, "packs", "allowed-pack"), { recursive: true });
    mkdirSync(join(home, "packs", "excluded-pack"), { recursive: true });

    writeFileSync(
      join(home, "profiles.json"),
      JSON.stringify({
        kinds: {
          coder: {
            packs: ["allowed-pack"],
          },
        },
      }),
      "utf8",
    );

    const flowDoc = (id: string) => `---
flow: 1
start: tool tool~^bash$
---
## facts
done: yes

## finished
when: done=yes
terminal: done
Done ${id}.

## step
when: done=?
act: tool~^bash$,command~check
ok: => done=yes
Run check for ${id}.
`;

    writeFileSync(join(home, "packs", "allowed-pack", "allowed-flow.md"), flowDoc("allowed"), "utf8");
    writeFileSync(join(home, "packs", "excluded-pack", "excluded-flow.md"), flowDoc("excluded"), "utf8");

    const res = await runInProc(
      ["trace", "--event", "tool", "--tool", "bash", "--command", "echo hi", "--kind", "coder", "--dir", work, "--home", home, "--json"],
      { cwd: work, env: { REFLEX_HOME: home } },
    );
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    const byKey = new Map<string, { status: string; reason?: string }>(
      json.flows.map((f: { key: string; status: string; reason?: string }) => [f.key, f]),
    );
    expect(byKey.get("pack/allowed-flow")?.status).toBe("started");
    expect(byKey.get("pack/excluded-flow")?.status).toBe("skipped");
    expect(byKey.get("pack/excluded-flow")?.reason).toBe("profile");
  });

  test("replayJsonlTrace and single-event trace with --host codex extract cmd and patch via CODEX_TOOL_INPUT_OPTIONS", async () => {
    const home = makeTempDir("reflex-home-");
    const work = makeTempDir("reflex-work-");

    writeFileSync(
      join(home, "bash-guard.md"),
      `---
on: tool
do: block
state: active
match: tool~^bash$,command~rm -rf
---
Do not run rm -rf.
`,
      "utf8",
    );
    writeFileSync(
      join(home, "patch-guard.md"),
      `---
on: tool
do: inject
state: active
match: tool~^edit$,content~bad
---
Avoid bad patch content.
`,
      "utf8",
    );

    const traceFile = join(work, "codex-cmd-patch.jsonl");
    writeFileSync(
      traceFile,
      [
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "shell",
          tool_input: { cmd: "rm -rf /tmp/x" },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            id: "msg-codex-1",
            content: [
              {
                type: "tool_use",
                id: "call-patch-1",
                name: "apply_patch",
                input: { patch: "bad" },
              },
            ],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const res = await runInProc(
      ["trace", "--trace", traceFile, "--host", "codex", "--dir", work, "--home", home, "--json"],
      { env: { REFLEX_HOME: home } },
    );
    expect(res.code).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.steps.length).toBe(2);
    expect(json.steps[0].signal.fields.tool).toBe("bash");
    expect(json.steps[0].signal.fields.command).toBe("rm -rf /tmp/x");
    expect(json.steps[0].fired.some((f: { id: string }) => f.id === "bash-guard")).toBe(true);
    expect(json.steps[1].signal.fields.tool).toBe("edit");
    expect(json.steps[1].signal.fields.content).toBe("bad");
    expect(json.steps[1].fired.some((f: { id: string }) => f.id === "patch-guard")).toBe(true);

    const single = await runInProc(
      [
        "trace",
        "--event",
        "tool",
        "--host",
        "codex",
        "--tool",
        "shell",
        "--args",
        '{"cmd":"rm -rf /tmp/x"}',
        "--dir",
        work,
        "--home",
        home,
        "--json",
      ],
      { env: { REFLEX_HOME: home } },
    );
    expect(single.code).toBe(0);
    const singleJson = JSON.parse(single.stdout);
    expect(singleJson.signal.fields.tool).toBe("bash");
    expect(singleJson.signal.fields.command).toBe("rm -rf /tmp/x");
    expect(singleJson.verdict.action).toBe("block");
  });

  test("evaluates holdout for scope: harness learned rules in <home>/learned/_harness", async () => {
    const home = makeTempDir("reflex-home-");
    const work = makeTempDir("reflex-work-");
    const harnessDir = join(home, "learned", "_harness");
    mkdirSync(harnessDir, { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({ holdout: 0.5 }), "utf8");

    const harnessRule = [
      "---",
      "on: tool",
      "match: tool~^bash$,command~npm\\s+test",
      "do: inject",
      "once: session",
      "state: active",
      "---",
      "Use pnpm test.",
      "<!-- reflex: learned 2026-11-30T00:00:00.000Z · project=_harness · tool=bash · sig=npm-test -->",
      "",
    ].join("\n");
    writeFileSync(join(harnessDir, "harness-pnpm.md"), harnessRule, "utf8");
    const hash = sha256(harnessRule);

    let heldSession = "harness-s0";
    let treatedSession = "harness-s1";
    for (let i = 0; i < 100; i++) {
      const cand = `harness-s-${i}`;
      const bucket = parseInt(sha256(`${cand}\u0000${hash}`).slice(0, 8), 16) / 0x1_0000_0000;
      if (bucket < 0.5) heldSession = cand;
      else treatedSession = cand;
    }

    const heldRes = await runInProc(
      ["trace", "--event", "tool", "--tool", "bash", "--command", "npm test", "--session", heldSession, "--dir", work, "--home", home, "--json"],
      { env: { REFLEX_HOME: home } },
    );
    expect(heldRes.code).toBe(0);
    const heldJson = JSON.parse(heldRes.stdout) as { rules: Array<{ id: string; scope: string; status: string; reason?: string }> };
    const heldEntry = heldJson.rules.find((r) => r.id === "harness-pnpm" && r.scope === "harness");
    expect(heldEntry).toMatchObject({ status: "skipped", reason: "holdout" });

    const treatedRes = await runInProc(
      ["trace", "--event", "tool", "--tool", "bash", "--command", "npm test", "--session", treatedSession, "--dir", work, "--home", home, "--json"],
      { env: { REFLEX_HOME: home } },
    );
    expect(treatedRes.code).toBe(0);
    const treatedJson = JSON.parse(treatedRes.stdout) as { rules: Array<{ id: string; scope: string; status: string; delivered?: boolean }> };
    const treatedEntry = treatedJson.rules.find((r) => r.id === "harness-pnpm" && r.scope === "harness");
    expect(treatedEntry).toMatchObject({ status: "fired", delivered: true });
  });

  test("evaluates args.<dotpath>~ in flow start: and act: across single-event --event tool and --trace JSONL replay", async () => {
    const home = makeTempDir("reflex-home-");
    const work = makeTempDir("reflex-work-");

    const argsFlow = [
      "---",
      "flow: 1",
      "start: tool tool~^mcp__gh__.*,args.action~^open$",
      "---",
      "## facts",
      "reviewed: yes",
      "merged: yes",
      "",
      "## step1",
      "when: reviewed=?",
      "act: tool~^mcp__gh__.*,args.action~^review$",
      "ok: => reviewed=yes",
      "Review PR first.",
      "",
      "## step2",
      "when: reviewed=yes, merged=?",
      "act: tool~^mcp__gh__.*,args.action~^merge$",
      "ok: => merged=yes",
      "Merge PR now.",
      "",
      "## done",
      "when: reviewed=yes, merged=yes",
      "terminal: done",
      "Done.",
      "",
    ].join("\n");
    writeFileSync(join(home, "args-flow.md"), argsFlow, "utf8");

    // 1. Single-event start via args.<dotpath>~
    const startRes = await runInProc(
      [
        "trace",
        "--event",
        "tool",
        "--tool",
        "mcp__gh__pr",
        "--args",
        '{"action":"open"}',
        "--dir",
        work,
        "--home",
        home,
        "--json",
      ],
      { cwd: work, env: { REFLEX_HOME: home } },
    );
    expect(startRes.code).toBe(0);
    const startJson = JSON.parse(startRes.stdout) as {
      flows: Array<{ key: string; status: string; stepAfter?: string }>;
    };
    expect(startJson.flows.find((f) => f.key === "user/args-flow")).toMatchObject({
      status: "started",
      stepAfter: "step1",
    });

    // 2. Single-event out-of-turn block against active session journal
    const jPath = journalPath(home, "sess-args", "claude-code");
    appendJournal(jPath, {
      type: "custom",
      customType: FLOW_TYPE,
      data: {
        key: "user/args-flow",
        run: { hash: sha256(argsFlow), active: true, gen: "g-args", facts: {}, stuck: 0, blocks: 0 },
      },
    });
    const blockRes = await runInProc(
      [
        "trace",
        "--event",
        "tool",
        "--tool",
        "mcp__gh__pr",
        "--args",
        '{"action":"merge"}',
        "--session",
        "sess-args",
        "--dir",
        work,
        "--home",
        home,
        "--json",
      ],
      { cwd: work, env: { REFLEX_HOME: home } },
    );
    expect(blockRes.code).toBe(0);
    const blockJson = JSON.parse(blockRes.stdout) as {
      verdict: { flowBlock?: string };
      flows: Array<{ key: string; status: string; stepBefore?: string; blockMessage?: string }>;
    };
    expect(blockJson.verdict.flowBlock).toContain('is at step "step1", not "step2"');
    expect(blockJson.flows.find((f) => f.key === "user/args-flow")).toMatchObject({
      status: "blocked",
      stepBefore: "step1",
    });

    // 3. JSONL replay: out-of-turn block on synthetic and PreToolUse rows
    const badTrace = join(work, "args-bad.jsonl");
    writeFileSync(
      badTrace,
      [
        JSON.stringify({ event: "tool", tool: "mcp__gh__pr", args: { action: "open" } }),
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "mcp__gh__pr",
          tool_input: { action: "merge" },
          tool_use_id: "c-merge",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const badReplay = await runInProc(["trace", "--trace", badTrace, "--dir", work, "--home", home, "--json"], {
      cwd: work,
      env: { REFLEX_HOME: home },
    });
    expect(badReplay.code).toBe(0);
    const badReplayJson = JSON.parse(badReplay.stdout) as {
      summary: { events: number; flowBlocks: number };
      steps: Array<{ flowBlock?: string; signal: { args?: Record<string, unknown> } }>;
    };
    expect(badReplayJson.summary.events).toBe(2);
    expect(badReplayJson.summary.flowBlocks).toBe(1);
    expect(badReplayJson.steps[0]?.signal.args).toEqual({ action: "open" });
    expect(badReplayJson.steps[0]?.flowBlock).toBeUndefined();
    expect(badReplayJson.steps[1]?.flowBlock).toContain('is at step "step1", not "step2"');

    // 4. JSONL replay: valid in-turn progression completes without flow blocks
    const goodTrace = join(work, "args-good.jsonl");
    writeFileSync(
      goodTrace,
      [
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "mcp__gh__pr",
          tool_input: { action: "open" },
          tool_use_id: "c1",
        }),
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "mcp__gh__pr",
          tool_input: { action: "review" },
          tool_use_id: "c2",
        }),
        JSON.stringify({
          hook_event_name: "PostToolUse",
          tool_name: "mcp__gh__pr",
          tool_input: { action: "review" },
          tool_response: "ok",
          tool_use_id: "c2",
        }),
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "mcp__gh__pr",
          tool_input: { action: "merge" },
          tool_use_id: "c3",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const goodReplay = await runInProc(["trace", "--trace", goodTrace, "--dir", work, "--home", home, "--json"], {
      cwd: work,
      env: { REFLEX_HOME: home },
    });
    expect(goodReplay.code).toBe(0);
    const goodReplayJson = JSON.parse(goodReplay.stdout) as { summary: { flowBlocks: number } };
    expect(goodReplayJson.summary.flowBlocks).toBe(0);
  });

  test("evaluates multi---path path_glob: flow guards and outside field in single-event and --trace replay modes", async () => {
    const home = makeTempDir("reflex-home-");
    const work = makeTempDir("reflex-work-");

    writeFileSync(
      join(home, "profiles.json"),
      JSON.stringify({
        kinds: {
          worker: { write: [work] },
        },
      }),
      "utf8",
    );

    writeFileSync(
      join(home, "outside-guard.md"),
      [
        "---",
        "on: tool",
        "do: block",
        "state: active",
        "match: tool~^edit$,outside~.",
        "---",
        "Outside project write blocked.",
        "",
      ].join("\n"),
      "utf8",
    );

    const globFlow = [
      "---",
      "flow: 1",
      "start: tool tool~^edit$,path_glob:src/**",
      "---",
      "## facts",
      "checked: yes",
      "built: yes",
      "",
      "## step1",
      "when: checked=?",
      "act: tool~^edit$,path_glob:tests/**",
      "ok: => checked=yes",
      "Edit tests first.",
      "",
      "## step2",
      "when: checked=yes, built=?",
      "act: tool~^edit$,path_glob:dist/**",
      "ok: => built=yes",
      "Update dist next.",
      "",
      "## done",
      "when: checked=yes, built=yes",
      "terminal: done",
      "Done.",
      "",
    ].join("\n");
    writeFileSync(join(home, "glob-flow.md"), globFlow, "utf8");

    // 1. Multi---path start via 2nd --path (src/app.ts)
    const startRes = await runInProc(
      [
        "trace",
        "--event",
        "tool",
        "--tool",
        "edit",
        "--path",
        "docs/readme.md",
        "--path",
        "src/app.ts",
        "--dir",
        work,
        "--home",
        home,
        "--json",
      ],
      { cwd: work, env: { REFLEX_HOME: home } },
    );
    expect(startRes.code).toBe(0);
    const startJson = JSON.parse(startRes.stdout) as {
      signal: { paths?: string[] };
      flows: Array<{ key: string; status: string; stepAfter?: string }>;
    };
    expect(startJson.signal.paths).toEqual(["docs/readme.md", "src/app.ts"]);
    expect(startJson.flows.find((f) => f.key === "user/glob-flow")).toMatchObject({
      status: "started",
      stepAfter: "step1",
    });

    // 2. Multi---path outside=1 when 2nd --path escapes project root
    const outRes = await runInProc(
      [
        "trace",
        "--event",
        "tool",
        "--tool",
        "edit",
        "--path",
        "src/app.ts",
        "--path",
        "../outside.ts",
        "--kind",
        "worker",
        "--dir",
        work,
        "--home",
        home,
        "--json",
      ],
      { cwd: work, env: { REFLEX_HOME: home } },
    );
    expect(outRes.code).toBe(0);
    const outJson = JSON.parse(outRes.stdout) as {
      signal: { fields: { outside?: string }; paths?: string[] };
      verdict: { action: string; block?: string };
    };
    expect(outJson.signal.paths).toEqual(["src/app.ts", "../outside.ts"]);
    expect(outJson.signal.fields.outside).toBe("edit ../outside.ts");
    expect(outJson.verdict.action).toBe("block");
    expect(outJson.verdict.block).toBe("user/outside-guard");

    const inRes = await runInProc(
      [
        "trace",
        "--event",
        "tool",
        "--tool",
        "edit",
        "--path",
        "src/app.ts",
        "--path",
        "tests/app.test.ts",
        "--kind",
        "worker",
        "--dir",
        work,
        "--home",
        home,
        "--json",
      ],
      { cwd: work, env: { REFLEX_HOME: home } },
    );
    expect(inRes.code).toBe(0);
    const inJson = JSON.parse(inRes.stdout) as {
      signal: { fields: { outside?: string } };
      verdict: { action: string };
    };
    expect(inJson.signal.fields.outside).toBeUndefined();
    expect(inJson.verdict.action).toBe("allow");

    // 3. Multi---path out-of-turn block against active session journal
    const jPath = journalPath(home, "sess-glob", "claude-code");
    appendJournal(jPath, {
      type: "custom",
      customType: FLOW_TYPE,
      data: {
        key: "user/glob-flow",
        run: { hash: sha256(globFlow), active: true, gen: "g-glob", facts: {}, stuck: 0, blocks: 0 },
      },
    });
    const blkRes = await runInProc(
      [
        "trace",
        "--event",
        "tool",
        "--tool",
        "edit",
        "--path",
        "docs/a.md",
        "--path",
        "dist/out.js",
        "--session",
        "sess-glob",
        "--dir",
        work,
        "--home",
        home,
        "--json",
      ],
      { cwd: work, env: { REFLEX_HOME: home } },
    );
    expect(blkRes.code).toBe(0);
    const blkJson = JSON.parse(blkRes.stdout) as {
      verdict: { flowBlock?: string };
      flows: Array<{ key: string; status: string }>;
    };
    expect(blkJson.verdict.flowBlock).toContain('is at step "step1", not "step2"');
    expect(blkJson.flows.find((f) => f.key === "user/glob-flow")?.status).toBe("blocked");

    // 4. JSONL replay: preserves row.paths, blocks out-of-turn via 2nd path, and computes outside
    const traceFile = join(work, "glob-outside.jsonl");
    writeFileSync(
      traceFile,
      [
        JSON.stringify({ event: "tool", tool: "edit", paths: ["docs/readme.md", "src/app.ts"] }),
        JSON.stringify({ event: "tool", tool: "edit", paths: ["docs/a.md", "dist/out.js"] }),
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "edit",
          tool_input: { paths: ["src/a.ts", "../escape.ts"] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const replayRes = await runInProc(
      ["trace", "--trace", traceFile, "--kind", "worker", "--dir", work, "--home", home, "--json"],
      { cwd: work, env: { REFLEX_HOME: home } },
    );
    expect(replayRes.code).toBe(0);
    const replayJson = JSON.parse(replayRes.stdout) as {
      summary: { events: number; flowBlocks: number };
      steps: Array<{
        signal: { paths?: string[]; fields: { outside?: string } };
        fired: Array<{ id: string; do: string }>;
        flowBlock?: string;
      }>;
    };
    expect(replayJson.summary.events).toBe(3);
    expect(replayJson.summary.flowBlocks).toBe(1);
    expect(replayJson.steps[0]?.signal.paths).toEqual(["docs/readme.md", "src/app.ts"]);
    expect(replayJson.steps[0]?.signal.fields.outside).toBeUndefined();
    expect(replayJson.steps[0]?.flowBlock).toBeUndefined();
    expect(replayJson.steps[1]?.signal.paths).toEqual(["docs/a.md", "dist/out.js"]);
    expect(replayJson.steps[1]?.flowBlock).toContain('is at step "step1", not "step2"');
    expect(replayJson.steps[2]?.signal.paths).toEqual(["src/a.ts", "../escape.ts"]);
    expect(replayJson.steps[2]?.signal.fields.outside).toBe("edit ../escape.ts");
    expect(replayJson.steps[2]?.fired.some((f) => f.id === "outside-guard" && f.do === "block")).toBe(true);
  });

  describe("--trace replay of when: sub flows", () => {
    const subFlow = [
      "---",
      "flow: 1",
      "start: tool tool~^(cad_doc_create|cad_doc_load)$",
      "when: sub, kind:cad",
      "state: active",
      "---",
      "## facts",
      "intake: done",
      "plan: done",
      "exported: done",
      "",
      "## intake_spec",
      "when: intake=?",
      "act: tool~^(cad_doc_|cad_route_request)",
      "ok: => intake=done",
      "Create the session.",
      "",
      "## plan_architecture",
      "when: intake=done, plan=?",
      "act: tool~^(cad_param_|cad_doc_inspect)",
      "ok: => plan=done",
      "Define parameters.",
      "",
      "## seal_and_export",
      "when: plan=done, exported=?",
      "act: tool~^cad_export_final$",
      "ok: => exported=done",
      "Export.",
      "",
      "## done",
      "when: exported=done",
      "terminal: done",
      "Done.",
      "",
    ].join("\n");

    const events = (sub: boolean) =>
      [
        { event: "tool", tool: "cad_doc_create", call: "c1", args: { doc_id: "a", name: "a" } },
        { event: "result", tool: "cad_doc_create", call: "c1", text: "ok" },
        { event: "tool", tool: "cad_export_final", call: "c2", args: { out_dir: "/tmp/x" } },
        { event: "result", tool: "cad_export_final", call: "c2", text: "ok" },
      ]
        .map((e) => JSON.stringify(sub ? { ...e, sub: true } : e))
        .join("\n") + "\n";

    type Replay = {
      summary: { flowBlocks: number };
      steps: Array<{ flowBlock?: string }>;
      flows?: Array<{ key: string; status: string; reason: string; detail?: string }>;
    };

    async function replay(rows: boolean, extra: string[]): Promise<Replay> {
      const home = makeTempDir("reflex-home-");
      const work = makeTempDir("reflex-work-");
      writeFileSync(join(home, "cad-authoring.md"), subFlow, "utf8");
      const traceFile = join(work, "t.jsonl");
      writeFileSync(traceFile, events(rows), "utf8");
      const res = await runInProc(
        ["trace", "--trace", traceFile, "--dir", work, "--home", home, "--kind", "cad", "--json", ...extra],
        { cwd: work, env: { REFLEX_HOME: home } },
      );
      expect(res.code).toBe(0);
      return JSON.parse(res.stdout) as Replay;
    }

    test("blocks the out-of-step export when events carry sub: true", async () => {
      const out = await replay(true, []);
      expect(out.summary.flowBlocks).toBe(1);
      expect(out.steps[2]?.flowBlock).toContain('is at step "plan_architecture", not "seal_and_export"');
      expect(out.flows ?? []).toEqual([]);
    });

    test("blocks the out-of-step export under --sub without a transcript flag", async () => {
      const out = await replay(false, ["--sub"]);
      expect(out.summary.flowBlocks).toBe(1);
      expect(out.steps[2]?.flowBlock).toContain('is at step "plan_architecture", not "seal_and_export"');
    });

    test("reports the flow as skipped for scope when no event is subagent-scoped", async () => {
      const out = await replay(false, []);
      expect(out.summary.flowBlocks).toBe(0);
      expect(out.flows).toHaveLength(1);
      expect(out.flows![0]).toMatchObject({ status: "skipped", reason: "scope" });
      expect(out.flows![0]!.detail).toContain("scope: sub");
    });

    test("switches scope per event in a mixed transcript without --sub", async () => {
      const home = makeTempDir("reflex-home-");
      const work = makeTempDir("reflex-work-");
      writeFileSync(join(home, "cad-authoring.md"), subFlow, "utf8");
      const traceFile = join(work, "mixed-scope.jsonl");
      writeFileSync(
        traceFile,
        [
          { event: "tool", tool: "cad_doc_create", call: "c1", args: { doc_id: "a", name: "a" }, sub: true },
          { event: "result", tool: "cad_doc_create", call: "c1", text: "ok", sub: true },
          { event: "tool", tool: "cad_export_final", call: "c2", args: { out_dir: "/tmp/x" } },
          { event: "tool", tool: "cad_export_final", call: "c3", args: { out_dir: "/tmp/x" }, sub: true },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
        "utf8",
      );
      const res = await runInProc(
        ["trace", "--trace", traceFile, "--dir", work, "--home", home, "--kind", "cad", "--json"],
        { cwd: work, env: { REFLEX_HOME: home } },
      );
      expect(res.code).toBe(0);
      const out = JSON.parse(res.stdout) as Replay;
      expect(out.summary.flowBlocks).toBe(1);
      expect(out.steps[2]?.flowBlock).toBeUndefined();
      expect(out.steps[3]?.flowBlock).toContain('is at step "plan_architecture", not "seal_and_export"');
    });

    test("shares effective subagent scope with when: sub rules under --sub and UserPromptSubmit sub: true", async () => {
      const home = makeTempDir("reflex-home-");
      const work = makeTempDir("reflex-work-");
      writeFileSync(join(home, "cad-authoring.md"), subFlow, "utf8");
      writeFileSync(
        join(home, "sub-tool-rule.md"),
        [
          "---",
          "on: tool",
          "when: sub",
          'match: cmd "deploy"',
          "do: block",
          "---",
          "Subagents cannot deploy.",
          "",
        ].join("\n"),
        "utf8",
      );
      // 1. --sub applies sub="1" to unmarked rows so when: sub rules match
      const unmarkedFile = join(work, "unmarked.jsonl");
      writeFileSync(
        unmarkedFile,
        JSON.stringify({ event: "tool", tool: "bash", command: "deploy" }) + "\n",
        "utf8",
      );
      const subFlagRes = await runInProc(
        ["trace", "--trace", unmarkedFile, "--dir", work, "--home", home, "--kind", "cad", "--sub", "--json"],
        { cwd: work, env: { REFLEX_HOME: home } },
      );
      expect(subFlagRes.code).toBe(0);
      const subFlagJson = JSON.parse(subFlagRes.stdout) as {
        steps: Array<{ signal: { fields: { sub?: string } }; fired: Array<{ id: string }> }>;
        flows: Array<{ status: string; reason: string }>;
      };
      expect(subFlagJson.steps[0]?.signal.fields.sub).toBe("1");
      expect(subFlagJson.steps[0]?.fired.some((d) => d.id === "sub-tool-rule")).toBe(true);
      expect(subFlagJson.flows).toEqual([]);

      // 2. UserPromptSubmit hook row with sub: true preserves sub="1" and enters subagent scope
      const hookPromptFile = join(work, "hook-prompt.jsonl");
      writeFileSync(
        hookPromptFile,
        JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "start-worker", sub: true }) + "\n",
        "utf8",
      );
      const hookPromptRes = await runInProc(
        ["trace", "--trace", hookPromptFile, "--dir", work, "--home", home, "--kind", "cad", "--json"],
        { cwd: work, env: { REFLEX_HOME: home } },
      );
      expect(hookPromptRes.code).toBe(0);
      const hookPromptJson = JSON.parse(hookPromptRes.stdout) as {
        steps: Array<{ signal: { fields: { sub?: string } } }>;
        flows: Array<{ status: string; reason: string }>;
      };
      expect(hookPromptJson.steps[0]?.signal.fields.sub).toBe("1");
      expect(hookPromptJson.flows).toEqual([]);
    });

    test("isolates main-only activeFlows from subagent rows unless inherited via reflex-bind", async () => {
      const home = makeTempDir("reflex-home-");
      const work = makeTempDir("reflex-work-");
      writeFileSync(
        join(home, "main-flow.md"),
        [
          "---",
          "flow: 1",
          "start: prompt text~^release$",
          "state: active",
          "---",
          "## facts",
          "checked: yes",
          "",
          "## check_step",
          "when: checked=?",
          'act: cmd "pnpm test"',
          "ok: => checked=yes",
          "Run tests first.",
          "",
          "## done",
          "when: checked=yes",
          "terminal: done",
          "Done.",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(home, "flow-gated-guard.md"),
        [
          "---",
          "on: tool",
          "when: flow:user/main-flow#check_step",
          'match: cmd "git push"',
          "do: block",
          "---",
          "Blocked while main-flow is at check_step.",
          "",
        ].join("\n"),
        "utf8",
      );

      // 1. Main activates main-flow; subagent without bind does NOT match when: flow:user/main-flow
      const isolatedTrace = join(work, "isolated.jsonl");
      writeFileSync(
        isolatedTrace,
        [
          { event: "prompt", text: "release" },
          { event: "tool", tool: "bash", command: "git push", sub: true },
          { event: "tool", tool: "bash", command: "git push" },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
        "utf8",
      );
      const isoRes = await runInProc(
        ["trace", "--trace", isolatedTrace, "--dir", work, "--home", home, "--json"],
        { cwd: work, env: { REFLEX_HOME: home } },
      );
      expect(isoRes.code).toBe(0);
      const isoJson = JSON.parse(isoRes.stdout) as {
        steps: Array<{ fired: Array<{ id: string }>; skipped: Array<{ id: string; reason: string }> }>;
      };
      expect(isoJson.steps[1]?.fired.some((d) => d.id === "flow-gated-guard")).toBe(false);
      expect(isoJson.steps[1]?.skipped.some((d) => d.id === "flow-gated-guard" && d.reason === "when")).toBe(true);
      expect(isoJson.steps[2]?.fired.some((d) => d.id === "flow-gated-guard")).toBe(true);

      // 2. Subagent with reflex-bind: flow=user/main-flow DOES inherit and evaluate the flow
      const boundTrace = join(work, "bound.jsonl");
      writeFileSync(
        boundTrace,
        [
          { event: "prompt", text: "reflex-bind: flow=user/main-flow\nComplete release task.", sub: true },
          { event: "tool", tool: "bash", command: "git push", sub: true },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
        "utf8",
      );
      const boundRes = await runInProc(
        ["trace", "--trace", boundTrace, "--dir", work, "--home", home, "--json"],
        { cwd: work, env: { REFLEX_HOME: home } },
      );
      expect(boundRes.code).toBe(0);
      const boundJson = JSON.parse(boundRes.stdout) as {
        steps: Array<{ fired: Array<{ id: string }> }>;
        flows: Array<{ key: string; status: string }>;
      };
      expect(boundJson.steps[1]?.fired.some((d) => d.id === "flow-gated-guard")).toBe(true);
      expect(boundJson.flows).toEqual([]);
    });

    test("main-session assistant turn boundary does not release subagent in-flight producer state", async () => {
      const home = makeTempDir("reflex-home-");
      const work = makeTempDir("reflex-work-");
      writeFileSync(join(home, "cad-authoring.md"), subFlow, "utf8");
      const traceFile = join(work, "turn-boundary.jsonl");
      writeFileSync(
        traceFile,
        [
          // Subagent starts flow and has an in-flight producer c-sub1 (no result yet)
          { event: "tool", tool: "cad_doc_create", call: "c-sub1", args: { doc_id: "a", name: "a" }, sub: true },
          // Main session runs a tool, gets its tool_result, then starts a new assistant message (main turn boundary)
          { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "m-t1", name: "Bash", input: { command: "echo hi" } }] } },
          { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "m-t1", content: "hi" }] } },
          { type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Main turn done." }] } },
          // Subagent producer c-sub1 now resolves; if subRt.turn() had been called, c-sub1 binding would have been cleared
          { event: "result", tool: "cad_doc_create", call: "c-sub1", text: "ok", sub: true },
          // Now subagent should be at plan_architecture (intake=done), so early cad_export_final must block at plan_architecture
          { event: "tool", tool: "cad_export_final", call: "c-sub2", args: { out_dir: "/tmp/x" }, sub: true },
        ]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
        "utf8",
      );
      const res = await runInProc(
        ["trace", "--trace", traceFile, "--dir", work, "--home", home, "--kind", "cad", "--json"],
        { cwd: work, env: { REFLEX_HOME: home } },
      );
      expect(res.code).toBe(0);
      const out = JSON.parse(res.stdout) as Replay;
      const lastStep = out.steps.at(-1);
      expect(lastStep?.flowBlock).toContain('is at step "plan_architecture", not "seal_and_export"');
    });
  });
});
