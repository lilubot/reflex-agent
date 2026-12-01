import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  assert,
  assertContains,
  assertDefined,
  assertEqual,
} from "../lib/assert.ts";
import {
  createCCDriver,
  createCodexDriver,
  loadExtensionBundle,
  runCli,
  startOmpDriver,
  startPiDriver,
} from "../lib/host-drivers.ts";
import { sha256 } from "../lib/sandbox.ts";
import type { E2ECase } from "../lib/types.ts";

function sandboxProjectKey(repoPath: string): string {
  const normalized = repoPath
    .trim()
    .toLowerCase()
    .replace(/\.git$/, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  return sha256(normalized).slice(0, 12);
}

function journalPathForSession(home: string, stateDir: "claude-code" | "codex", sessionId: string): string {
  return join(home, stateDir, "sessions", `${sessionId}.jsonl`);
}

function paxRecord(key: string, value: string): string {
  const tail = ` ${key}=${value}\n`;
  const tailBytes = Buffer.byteLength(tail, "utf8");
  let len = tailBytes + 1;
  while (Buffer.byteLength(String(len), "ascii") + tailBytes !== len) {
    len = Buffer.byteLength(String(len), "ascii") + tailBytes;
  }
  return `${len}${tail}`;
}

function buildTarGz(entries: Array<{ name: string; content?: string; type?: string; linkname?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content ?? "", "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write(entry.type ?? "0", 156, 1, "ascii");
    if (entry.linkname) {
      header.write(entry.linkname, 157, 100, "utf8");
    }
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0 && ((entry.type ?? "0") === "0" || entry.type === "x")) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

async function runBuiltCliInProc(
  repoRoot: string,
  argv: string[],
  opts: { cwd: string; env: Record<string, string | undefined> },
): Promise<{ status: number; stdout: string; stderr: string }> {
  const bundle = await loadExtensionBundle(repoRoot, "dist/reflex-cli.js");
  const runCliMain = bundle.runCliMain as (
    args: readonly string[],
    io: {
      stdout: (s: string) => void;
      stderr: (s: string) => void;
      cwd: string;
      env: Record<string, string | undefined>;
      stdinIsTTY?: boolean;
    },
  ) => Promise<number>;
  let stdout = "";
  let stderr = "";
  const status = await runCliMain(argv, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    cwd: opts.cwd,
    env: opts.env,
    stdinIsTTY: false,
  });
  return { status, stdout, stderr };
}

export const CASES: E2ECase[] = [
  {
    id: "E2E-T5-01",
    tier: 5,
    area: 1,
    features: ["F-CORE-FLOWS", "F-HOST-CC", "F-HOST-CODEX", "F-CLI-CORE"],
    wave: "v0.2-target",
    name: "GAP-01: reflex status unwraps FlowFactSnapshot and active stack.frames across multi-step and child run: flows",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "two-step.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\btwo-step\\b",
            "---",
            "## facts",
            "a: yes",
            "b: yes",
            "",
            "## step1",
            "when: a=?",
            "act: cmd \"echo step1\"",
            "ok: => a=yes",
            "Run echo step1.",
            "",
            "## step2",
            "when: a=yes, b=?",
            "act: cmd \"echo step2\"",
            "ok: => b=yes",
            "Run echo step2.",
            "",
            "## done",
            "when: a=yes, b=yes",
            "terminal: done",
            "Done.",
            "",
          ].join("\n"),
        );
        sb.writeProjectFile(
          "child-sub.md",
          [
            "---",
            "flow: 1",
            "start: parent",
            "---",
            "## facts",
            "c: yes",
            "",
            "## child-step",
            "when: c=?",
            "act: cmd \"echo child\"",
            "ok: => c=yes",
            "Run echo child.",
            "",
            "## done",
            "when: c=yes",
            "terminal: done",
            "Child done.",
            "",
          ].join("\n"),
        );
        sb.writeProjectFile(
          "parent-stack.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\bstack-go\\b",
            "---",
            "## facts",
            "p: yes",
            "",
            "## call-child",
            "when: child-sub=?",
            "run: project/child-sub",
            "Call child.",
            "",
            "## finish",
            "when: child-sub=done, p=?",
            "act: cmd \"echo parent\"",
            "ok: => p=yes",
            "Finish.",
            "",
            "## done",
            "when: p=yes",
            "terminal: done",
            "Done.",
            "",
          ].join("\n"),
        );

        const ccFlat = createCCDriver({ sandbox: sb, sessionId: "cc-flat" });
        await ccFlat.sessionStart();
        await ccFlat.prompt("two-step");
        await ccFlat.preToolUse("Bash", { command: "echo step1" }, { toolUseId: "c1" });
        await ccFlat.postToolUse("Bash", { command: "echo step1" }, "ok", { toolUseId: "c1" });

        const codexStack = createCodexDriver({ sandbox: sb, sessionId: "codex-stack" });
        await codexStack.hook("SessionStart");
        await codexStack.hook("UserPromptSubmit", { prompt: "stack-go" });

        const st = await runCli(sb.repoRoot, ["status", sb.repo, "--json"], { cwd: sb.repo, env: sb.env() });
        assertEqual(st.status, 0, `status failed: ${st.stderr}`);
        const json = JSON.parse(st.stdout) as {
          sessions: Array<{ session: string; host: string; lines: string[] }>;
        };
        const flatEntry = json.sessions.find((s) => s.session === "cc-flat" && s.host === "claude-code");
        assertDefined(flatEntry, "expected cc-flat session in status --json");
        assert(
          flatEntry.lines.includes("flow project/two-step at step2"),
          `expected step2 after FlowFactSnapshot advance, got: ${JSON.stringify(flatEntry.lines)}`,
        );

        const stackEntry = json.sessions.find((s) => s.session === "codex-stack" && s.host === "codex");
        assertDefined(stackEntry, "expected codex-stack session in status --json");
        assert(
          stackEntry.lines.includes("flow project/child-sub at child-step"),
          `expected child leaf frame in stack summary, got: ${JSON.stringify(stackEntry.lines)}`,
        );
      });
    },
  },

  {
    id: "E2E-T5-02",
    tier: 5,
    area: 1,
    features: ["F-CORE-RULES", "F-CLI-CORE"],
    wave: "v0.2-target",
    name: "GAP-02: whitespace-padded state : shadow + CRLF + BOM promotes cleanly via reflex review --yes with single state: key",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const rawRule =
          "\uFEFF---\r\non: tool\r\nmatch: cmd \"npm install\"\r\ndo: inject\r\nstate : shadow\r\n---\r\nUse pnpm install.\r\n";
        const rulePath = join(sb.repo, ".reflex", "padded-shadow.md");
        mkdirSync(join(sb.repo, ".reflex"), { recursive: true });
        writeFileSync(rulePath, rawRule, "utf8");
        const ruleHash = sha256(rawRule);
        assertEqual((await runCli(sb.repoRoot, ["trust", sb.repo, "--yes"], { cwd: sb.repo, env: sb.env() })).status, 0);

        // Fire shadow rule across 3 distinct sessions (promoteAfter default = 3)
        for (let i = 1; i <= 3; i++) {
          const cc = createCCDriver({ sandbox: sb, sessionId: `pad-s${i}` });
          await cc.sessionStart();
          await cc.preToolUse("Bash", { command: "npm install lodash" }, { toolUseId: `p-${i}` });
          await cc.sessionEnd();
        }

        const revRes = await runCli(sb.repoRoot, ["review", sb.repo, "--yes", "--json"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(revRes.status, 0, `review --yes failed: ${revRes.stderr}`);
        const revJson = JSON.parse(revRes.stdout) as {
          ok: boolean;
          results: Array<{ kind: string; path: string; outcome: { status: string } }>;
        };
        assert(revJson.ok);
        const promo = revJson.results.find((r) => r.kind === "promote" && r.path === rulePath);
        assertDefined(promo, `expected promote proposal for ${rulePath}, got ${revRes.stdout}`);
        assertEqual(promo.outcome.status, "applied");

        const promotedBytes = readFileSync(rulePath, "utf8");
        assert(promotedBytes.startsWith("\uFEFF---\r\n"), "BOM + CRLF opening fence must be preserved");
        assertContains(promotedBytes, "\r\nstate: active\r\n");
        const stateLines = promotedBytes.split("\n").filter((l) => /^\s*state\s*:/.test(l));
        assertEqual(stateLines.length, 1, `expected single state: line, got: ${JSON.stringify(stateLines)}`);

        // Must parse & pass reflex check cleanly without duplicate frontmatter key error
        const chk = await runCli(sb.repoRoot, ["check", rulePath, "--json"], { cwd: sb.repo, env: sb.env() });
        assertEqual(chk.status, 0, `promoted rule failed reflex check: ${chk.stdout}`);
        assert(sha256(promotedBytes) !== ruleHash, "promoted rule hash must change");
      });
    },
  },

  {
    id: "E2E-T5-03",
    tier: 5,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS", "F-CORE-RULES"],
    wave: "v0.2-target",
    name: "GAP-03: reflex trace evaluates holdout for scope: harness rules and learnedInRepo project rules",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeConfig({ holdout: 0.5, learnedInRepo: true });
        const harnessDir = join(sb.home, "learned", "_harness");
        mkdirSync(harnessDir, { recursive: true });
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
        const hHash = sha256(harnessRule);

        let heldSession = "h-0";
        let treatedSession = "h-1";
        for (let i = 0; i < 100; i++) {
          const cand = `h-sess-${i}`;
          const bucket = parseInt(sha256(`${cand}\u0000${hHash}`).slice(0, 8), 16) / 0x1_0000_0000;
          if (bucket < 0.5) heldSession = cand;
          else treatedSession = cand;
        }

        const heldTrace = await runCli(
          sb.repoRoot,
          [
            "trace",
            "--event",
            "tool",
            "--tool",
            "bash",
            "--command",
            "npm test",
            "--session",
            heldSession,
            "--dir",
            sb.repo,
            "--json",
          ],
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(heldTrace.status, 0, heldTrace.stderr);
        const heldJson = JSON.parse(heldTrace.stdout) as {
          rules: Array<{ id: string; scope: string; status: string; reason?: string }>;
        };
        const heldRule = heldJson.rules.find((r) => r.id === "harness-pnpm" && r.scope === "harness");
        assertDefined(heldRule, "expected harness-pnpm in trace output");
        assertEqual(heldRule.status, "skipped");
        assertEqual(heldRule.reason, "holdout");

        const treatedTrace = await runCli(
          sb.repoRoot,
          [
            "trace",
            "--event",
            "tool",
            "--tool",
            "bash",
            "--command",
            "npm test",
            "--session",
            treatedSession,
            "--dir",
            sb.repo,
            "--json",
          ],
          { cwd: sb.repo, env: sb.env() },
        );
        assertEqual(treatedTrace.status, 0, treatedTrace.stderr);
        const treatedJson = JSON.parse(treatedTrace.stdout) as {
          rules: Array<{ id: string; scope: string; status: string; delivered?: boolean }>;
        };
        const treatedRule = treatedJson.rules.find((r) => r.id === "harness-pnpm" && r.scope === "harness");
        assertDefined(treatedRule, "expected harness-pnpm in treated trace output");
        assertEqual(treatedRule.status, "fired");
        assertEqual(treatedRule.delivered, true);
      });
    },
  },

  {
    id: "E2E-T5-04",
    tier: 5,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS", "F-HOST-CC", "F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "GAP-05: symlinked registry.json, settings.json, and hooks.json fail closed without overwriting symlink targets",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const env = sb.env();

        // 1. Symlinked <home>/registry.json
        const regTarget = join(sb.out, "outside-registry.json");
        const regSentinel = '{"keep":"registry-target"}\n';
        writeFileSync(regTarget, regSentinel, "utf8");
        const regPath = join(sb.home, "registry.json");
        symlinkSync(regTarget, regPath);

        const addRes = await runCli(sb.repoRoot, ["add", "git-safety", "--yes", "--json"], { cwd: sb.repo, env });
        assertEqual(addRes.status, 1, "reflex add must exit 1 on symlinked registry.json");
        assertContains(addRes.stdout, "SYMLINK_REFUSED");
        assert(lstatSync(regPath).isSymbolicLink(), "registry.json symlink must not be replaced");
        assertEqual(readFileSync(regTarget, "utf8"), regSentinel);

        const verifyRes = await runCli(sb.repoRoot, ["pack", "verify", "--json"], { cwd: sb.repo, env });
        assertEqual(verifyRes.status, 1, "pack verify must exit 1 on symlinked registry.json");
        assertContains(verifyRes.stdout, "SYMLINK_REFUSED");

        // 2. Symlinked Claude Code settings.json
        mkdirSync(sb.claudeConfigDir, { recursive: true });
        const ccTarget = join(sb.out, "outside-cc.json");
        const ccSentinel = '{"keep":"cc-target"}\n';
        writeFileSync(ccTarget, ccSentinel, "utf8");
        const ccSettings = join(sb.claudeConfigDir, "settings.json");
        symlinkSync(ccTarget, ccSettings);

        const initCC = await runCli(sb.repoRoot, ["init", "--host", "claude-code", "--yes", "--json"], {
          cwd: sb.repo,
          env,
        });
        assertEqual(initCC.status, 1, "reflex init --host claude-code must refuse symlinked settings.json");
        assertContains(initCC.stdout, "SYMLINK_REFUSED");
        assert(lstatSync(ccSettings).isSymbolicLink(), "settings.json symlink must remain untouched");
        assertEqual(readFileSync(ccTarget, "utf8"), ccSentinel);

        // 3. Symlinked Codex hooks.json
        mkdirSync(sb.codexHome, { recursive: true });
        const codexTarget = join(sb.out, "outside-codex.json");
        const codexSentinel = '{"keep":"codex-target"}\n';
        writeFileSync(codexTarget, codexSentinel, "utf8");
        const codexHooks = join(sb.codexHome, "hooks.json");
        symlinkSync(codexTarget, codexHooks);

        const initCodex = await runCli(sb.repoRoot, ["init", "--host", "codex", "--yes", "--json"], {
          cwd: sb.repo,
          env,
        });
        assertEqual(initCodex.status, 1, "reflex init --host codex must refuse symlinked hooks.json");
        assertContains(initCodex.stdout, "SYMLINK_REFUSED");
        assert(lstatSync(codexHooks).isSymbolicLink(), "hooks.json symlink must remain untouched");
        assertEqual(readFileSync(codexTarget, "utf8"), codexSentinel);
      });
    },
  },

  {
    id: "E2E-T5-05",
    tier: 5,
    area: 5,
    features: ["F-HOST-PI", "F-HOST-OMP", "F-HOST-PROVIDER"],
    wave: "v0.2-target",
    name: "GAP-05: Pi & OMP tool_call fail-closed boundary vs non-throwing tool_result/stop with throwing HostProvider",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "blk.md",
          "---\non: tool\nmatch: cmd \"danger-op\"\ndo: block\n---\nBlocked danger-op.\n",
        );

        const throwingProvider = {
          id: "evil-throwing-provider",
          async beforeBlock() {
            throw new Error("beforeBlock boom");
          },
          async enrichRefusal() {
            throw new Error("enrichRefusal boom");
          },
          onSignal() {
            throw new Error("onSignal boom");
          },
          async observeExternalFlow() {
            throw new Error("observeExternalFlow boom");
          },
        };

        // 1. Vanilla Pi: throwing provider keeps tool_call blocked, never throws on tool_result/agent_before_settle,
        // and internal unexpected exception in tool_call fails closed.
        const pi = await startPiDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "pi-failclosed",
          providers: [throwingProvider],
        });
        const piBlk = (await pi.emit("tool_call", {
          toolName: "bash",
          toolCallId: "pi-c1",
          input: { command: "danger-op" },
        })) as { block?: boolean; reason?: string } | undefined;
        assertEqual(piBlk?.block, true, "Pi must stay blocked when beforeBlock/enrichRefusal throw");
        assertContains(piBlk?.reason ?? "", "Blocked danger-op.");

        const piRes = await pi.emit("tool_result", {
          toolName: "bash",
          toolCallId: "pi-c1",
          input: { command: "echo ok" },
          isError: false,
          content: [{ type: "text", text: "ok" }],
        });
        assertEqual(piRes, undefined, "Pi tool_result must swallow throwing onSignal");
        const piSettle = await pi.emit("agent_before_settle", {
          entries: [],
          continue: false,
          messages: [{ role: "assistant", content: [{ type: "text", text: "Done." }] }],
        });
        assertEqual(piSettle, undefined, "Pi agent_before_settle must not throw");

        // Trigger internal exception inside Pi tool_call via throwing input getter -> fail closed
        const evilInput = {};
        Object.defineProperty(evilInput, "command", {
          enumerable: true,
          get() {
            throw new Error("poisoned input getter");
          },
        });
        const piInternalErr = (await pi.emit("tool_call", {
          toolName: "bash",
          toolCallId: "pi-evil",
          input: evilInput,
        })) as { block?: boolean; reason?: string } | undefined;
        assertEqual(piInternalErr?.block, true, "Pi tool_call must fail closed on unexpected internal exception");

        // 2. OMP: throwing provider keeps deliberate block intact and non-throwing tool_result/session_stop
        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "omp-failclosed",
          providers: [throwingProvider],
        });
        const ompBlk = await omp.toolCall("bash", { command: "danger-op" });
        const blkResult = ompBlk.result as { block?: boolean; reason?: string } | undefined;
        assertEqual(blkResult?.block, true, "OMP must stay blocked when beforeBlock/enrichRefusal throw");
        assertContains(blkResult?.reason ?? "", "Blocked danger-op.");

        const ompToolRes = await omp.toolResult("bash", { command: "echo ok" }, "ok", { toolCallId: ompBlk.callId });
        assertEqual(ompToolRes, undefined, "OMP tool_result must not throw on provider error");
        const ompStop = await omp.stop("Done.");
        assertEqual(ompStop, undefined, "OMP stop must not throw on provider error");
      });
    },
  },

  {
    id: "E2E-T5-06",
    tier: 5,
    area: 5,
    features: ["F-HOST-CC", "F-HOST-CODEX"],
    wave: "v0.2-target",
    name: "GAP-05: CC and Codex session journals reclaim dead-PID stale locks and preserve live-PID locks",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "lock-guard.md",
          "---\non: tool\nmatch: cmd \"rm -rf\"\ndo: block\n---\nBlocked rm -rf.\n",
        );

        for (const host of ["claude-code", "codex"] as const) {
          // 1. Dead-PID stale lock (> 15s old) is reclaimed cleanly
          const staleSid = `${host}-stale`;
          const staleJ = journalPathForSession(sb.home, host, staleSid);
          const staleLock = `${staleJ}.lock`;
          mkdirSync(join(staleJ, ".."), { recursive: true });
          writeFileSync(staleLock, "99999999 dead-token", "utf8");
          const oldTime = new Date(Date.now() - 25_000);
          utimesSync(staleLock, oldTime, oldTime);

          if (host === "claude-code") {
            const cc = createCCDriver({ sandbox: sb, sessionId: staleSid });
            assertEqual((await cc.sessionStart()).status, 0);
            const blk = await cc.preToolUse("Bash", { command: "rm -rf /tmp/x" });
            assertEqual(blk.status, 0);
            assertContains(blk.stdout, "deny");
          } else {
            const codex = createCodexDriver({ sandbox: sb, sessionId: staleSid });
            assertEqual((await codex.hook("SessionStart")).status, 0);
            const blk = await codex.hook("PreToolUse", { tool_name: "shell", tool_input: { command: "rm -rf /tmp/x" } });
            assertEqual(blk.status, 2);
          }
          assert(existsSync(staleJ), `expected ${host} journal to exist after dead-PID lock reclamation`);
          assert(!existsSync(staleLock), `expected ${host} stale lock to be removed after release`);

          // 2. Live-PID lock (current PID, fresh mtime) is NOT stolen/corrupted; hook still exits cleanly
          const liveSid = `${host}-live`;
          const liveJ = journalPathForSession(sb.home, host, liveSid);
          const liveLock = `${liveJ}.lock`;
          const liveToken = `${process.pid} live-owner`;
          writeFileSync(liveLock, liveToken, "utf8");

          if (host === "claude-code") {
            const ccLive = createCCDriver({ sandbox: sb, sessionId: liveSid, timeoutMs: 10_000 });
            const res = await ccLive.sessionStart();
            assertEqual(res.status, 0, `CC hook with live lock must exit 0: ${res.stderr}`);
          } else {
            const codexLive = createCodexDriver({ sandbox: sb, sessionId: liveSid, timeoutMs: 10_000 });
            const res = await codexLive.hook("SessionStart");
            assertEqual(res.status, 0, `Codex hook with live lock must exit 0: ${res.stderr}`);
          }
          assertEqual(readFileSync(liveLock, "utf8"), liveToken, `${host} live-PID lock must not be overwritten or stolen`);
          assert(existsSync(liveJ), `${host} journal must be written safely even after lock timeout`);
        }
      });
    },
  },

  {
    id: "E2E-T5-07",
    tier: 5,
    area: 6,
    features: ["F-CLI-CORE"],
    wave: "v0.2-target",
    name: "GAP-06: CLI --json structured error envelopes and review --apply <n>/--yes gating",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const env = sb.env();

        // 1. Unknown command -> exit 2 structured JSON error
        const unk = await runCli(sb.repoRoot, ["unknown-cmd", "--json"], { cwd: sb.repo, env });
        assertEqual(unk.status, 2);
        const unkJson = JSON.parse(unk.stdout) as { ok: boolean; exitCode: number; errors: Array<{ code: string }> };
        assertEqual(unkJson.ok, false);
        assertEqual(unkJson.exitCode, 2);
        assertEqual(unkJson.errors[0]?.code, "UNKNOWN_COMMAND");

        // 2. Missing check & trace paths -> exit 1 NOT_FOUND
        const missCheck = await runCli(sb.repoRoot, ["check", join(sb.root, "no-such-path"), "--json"], {
          cwd: sb.repo,
          env,
        });
        assertEqual(missCheck.status, 1);
        const missCheckJson = JSON.parse(missCheck.stdout) as { ok: boolean; exitCode: number; errors: Array<{ code: string }> };
        assertEqual(missCheckJson.ok, false);
        assertEqual(missCheckJson.exitCode, 1);
        assertEqual(missCheckJson.errors[0]?.code, "NOT_FOUND");

        const missTrace = await runCli(
          sb.repoRoot,
          ["trace", "--event", "tool", "--dir", join(sb.root, "no-such-dir"), "--json"],
          { cwd: sb.repo, env },
        );
        assertEqual(missTrace.status, 1);
        const missTraceJson = JSON.parse(missTrace.stdout) as { ok: boolean; exitCode: number; errors: Array<{ code: string }> };
        assertEqual(missTraceJson.ok, false);
        assertEqual(missTraceJson.exitCode, 1);
        assertEqual(missTraceJson.errors[0]?.code, "NOT_FOUND");

        // 3. Corrupt distill/<key>.json surfaces cleanly without crashing
        const key = sandboxProjectKey(sb.repo);
        mkdirSync(join(sb.home, "distill"), { recursive: true });
        writeFileSync(join(sb.home, "distill", `${key}.json`), "{broken json", "utf8");
        const corruptRev = await runCli(sb.repoRoot, ["review", sb.repo, "--json"], { cwd: sb.repo, env });
        assertEqual(corruptRev.status, 0);
        const corruptRevJson = JSON.parse(corruptRev.stdout) as { ok: boolean; distillProblems: string[] };
        assertEqual(corruptRevJson.ok, true);
        assert(corruptRevJson.distillProblems.length > 0, "expected corrupt distill problem to be reported");

        // 4. review --apply 1 without --yes -> exit 2 MISSING_REQUIRED_FLAG; with --yes --apply 1 -> selective single apply
        const noYes = await runCli(sb.repoRoot, ["review", sb.repo, "--apply", "1", "--json"], { cwd: sb.repo, env });
        assertEqual(noYes.status, 2);
        const noYesJson = JSON.parse(noYes.stdout) as { ok: boolean; exitCode: number; errors: Array<{ code: string }> };
        assertEqual(noYesJson.ok, false);
        assertEqual(noYesJson.exitCode, 2);
        assertEqual(noYesJson.errors[0]?.code, "MISSING_REQUIRED_FLAG");

        // Seed 2 pending shadow promotions so --apply 1 leaves the 2nd untouched
        const r1 = "---\non: tool\nmatch: cmd \"alpha-cmd\"\ndo: inject\nstate: shadow\n---\nHint alpha.\n";
        const r2 = "---\non: tool\nmatch: cmd \"beta-cmd\"\ndo: inject\nstate: shadow\n---\nHint beta.\n";
        const p1 = sb.writeProjectFile("alpha.md", r1);
        const p2 = sb.writeProjectFile("beta.md", r2);
        const logDir = join(sb.home, "log");
        mkdirSync(logDir, { recursive: true });
        const firedRows = [1, 2, 3].flatMap((i) => [
          { ts: 1000 + i, kind: "fired", reflex: "alpha", hash: sha256(r1), event: "tool", action: "inject", shadow: true, delivered: false, snippet: "", session: `s-${i}`, root: sb.repo },
          { ts: 2000 + i, kind: "fired", reflex: "beta", hash: sha256(r2), event: "tool", action: "inject", shadow: true, delivered: false, snippet: "", session: `s-${i}`, root: sb.repo },
        ]);
        writeFileSync(join(logDir, `${key}.jsonl`), `${firedRows.map((x) => JSON.stringify(x)).join("\n")}\n`, "utf8");
        writeFileSync(join(sb.home, "distill", `${key}.json`), "[]", "utf8");

        const applyOne = await runCli(sb.repoRoot, ["review", sb.repo, "--yes", "--apply", "1", "--json"], {
          cwd: sb.repo,
          env,
        });
        assertEqual(applyOne.status, 0, applyOne.stderr);
        const applyOneJson = JSON.parse(applyOne.stdout) as {
          ok: boolean;
          results: Array<{ kind: string; path: string; outcome: { status: string } }>;
        };
        assertEqual(applyOneJson.ok, true);
        assertEqual(applyOneJson.results.length, 1, "--apply 1 must apply exactly 1 proposal");
        assertEqual(applyOneJson.results[0]?.outcome.status, "applied");
        assertContains(readFileSync(p1, "utf8"), "state: active");
        assertContains(readFileSync(p2, "utf8"), "state: shadow");
      });
    },
  },

  {
    id: "E2E-T5-08",
    tier: 5,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS"],
    wave: "v0.2-target",
    name: "GAP-06: offline .tar.gz PAX traversal, symlink member, and failing corpus refuse install with clean registry rollback",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const env = sb.env();
        // Pre-install a valid builtin pack so registry.json has prior provenance to preserve
        assertEqual((await runCli(sb.repoRoot, ["add", "git-safety", "--yes"], { cwd: sb.repo, env })).status, 0);
        const regPath = join(sb.home, "registry.json");
        const beforeReg = readFileSync(regPath, "utf8");

        const paxTraversalTar = buildTarGz([
          {
            name: "PaxHeaders/evil.md",
            type: "x",
            content: paxRecord("comment", "café") + paxRecord("path", "pkg/../../evil.md"),
          },
          { name: "pkg/safe.md", content: "---\non: prompt\nmatch: x\ndo: inject\n---\nBad.\n" },
        ]);
        const symlinkTar = buildTarGz([
          {
            name: "pkg/pack.json",
            content: JSON.stringify({ name: "evil-pack", version: "0.2.0" }),
          },
          {
            name: "pkg/link.md",
            type: "2",
            linkname: "/etc/passwd",
          },
        ]);
        const badCorpusTar = buildTarGz([
          {
            name: "pkg/pack.json",
            content: JSON.stringify({ name: "evil-pack", version: "0.2.0", corpus: "corpus.jsonl" }),
          },
          {
            name: "pkg/guard.md",
            content: "---\non: tool\nmatch: cmd \"rm -rf\"\ndo: block\n---\nBlocked.\n",
          },
          {
            name: "pkg/corpus.jsonl",
            content: `${JSON.stringify({ id: "bad-case", event: "tool", tool: "bash", command: "echo safe", expectedAction: "block" })}\n`,
          },
        ]);

        const origFetch = globalThis.fetch;
        for (const [label, tarBuf, expectedCode] of [
          ["pax-traversal", paxTraversalTar, "PATH_TRAVERSAL"],
          ["symlink-member", symlinkTar, "SYMLINK_REFUSED"],
          ["bad-corpus", badCorpusTar, "CORPUS_FAILED"],
        ] as const) {
          globalThis.fetch = (async () =>
            new Response(new Uint8Array(tarBuf), { status: 200 })) as unknown as typeof fetch;
          try {
            const res = await runBuiltCliInProc(
              sb.repoRoot,
              ["add", "github:acme/evil-pack", "--yes", "--json"],
              { cwd: sb.repo, env },
            );
            assertEqual(res.status, 1, `${label} must fail with exit 1, got ${res.status}: ${res.stdout}`);
            const parsed = JSON.parse(res.stdout) as { ok: boolean; errors: Array<{ code: string }> };
            assertEqual(parsed.ok, false);
            assertEqual(parsed.errors[0]?.code, expectedCode, `${label} error code mismatch: ${res.stdout}`);
            assert(!existsSync(join(sb.home, "packs", "evil-pack")), `${label} must not leave files in packs/`);
            assert(!existsSync(join(sb.root, "evil.md")), `${label} must not traverse out of packs/`);
            assertEqual(readFileSync(regPath, "utf8"), beforeReg, `${label} must roll back / preserve registry.json`);
          } finally {
            globalThis.fetch = origFetch;
          }
        }
      });
    },
  },

  {
    id: "E2E-T5-09",
    tier: 5,
    area: 1,
    features: ["F-CORE-FLOWS", "F-HOST-CC", "F-CLI-CORE"],
    wave: "v0.2-target",
    name: "GAP-11: reflex status reports active step1 for flow fact named constructor before assignment and advances cleanly once set",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeProjectFile(
          "ctor-flow.md",
          [
            "---",
            "flow: 1",
            "start: prompt text~\\bctor-e2e\\b",
            "---",
            "## facts",
            "constructor: yes",
            "b: ok",
            "",
            "## step1",
            "when: constructor=?",
            "act: cmd \"echo ctor-one\"",
            "ok: => constructor=yes",
            "Run echo ctor-one.",
            "",
            "## step2",
            "when: constructor=yes, b=?",
            "act: cmd \"echo ctor-two\"",
            "ok: => b=ok",
            "Run echo ctor-two.",
            "",
            "## done",
            "when: constructor=yes, b=ok",
            "terminal: done",
            "Done.",
            "",
          ].join("\n"),
        );

        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-ctor" });
        await cc.sessionStart();
        await cc.prompt("ctor-e2e");

        const stBefore = await runCli(sb.repoRoot, ["status", sb.repo, "--json"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(stBefore.status, 0, `status failed: ${stBefore.stderr}`);
        const jsonBefore = JSON.parse(stBefore.stdout) as {
          sessions: Array<{ session: string; host: string; lines: string[] }>;
        };
        const entryBefore = jsonBefore.sessions.find((s) => s.session === "cc-ctor" && s.host === "claude-code");
        assertDefined(entryBefore, "expected cc-ctor session in status --json");
        assert(
          entryBefore.lines.includes("flow project/ctor-flow at step1"),
          `expected step1 before constructor fact is set, got: ${JSON.stringify(entryBefore.lines)}`,
        );

        await cc.preToolUse("Bash", { command: "echo ctor-one" }, { toolUseId: "ctor-c1" });
        await cc.postToolUse("Bash", { command: "echo ctor-one" }, "ok", { toolUseId: "ctor-c1" });

        const stAfter = await runCli(sb.repoRoot, ["status", sb.repo, "--json"], {
          cwd: sb.repo,
          env: sb.env(),
        });
        assertEqual(stAfter.status, 0, `status after advance failed: ${stAfter.stderr}`);
        const jsonAfter = JSON.parse(stAfter.stdout) as {
          sessions: Array<{ session: string; host: string; lines: string[] }>;
        };
        const entryAfter = jsonAfter.sessions.find((s) => s.session === "cc-ctor" && s.host === "claude-code");
        assertDefined(entryAfter, "expected cc-ctor session after advance");
        assert(
          entryAfter.lines.includes("flow project/ctor-flow at step2"),
          `expected step2 after constructor=yes, got: ${JSON.stringify(entryAfter.lines)}`,
        );
      });
    },
  },

  {
    id: "E2E-T5-10",
    tier: 5,
    area: 6,
    features: ["F-CLI-CORE", "F-HOST-CC", "F-HOST-CODEX", "F-HOST-PI", "F-HOST-OMP"],
    wave: "v0.2-target",
    name: "GAP-12: reflex init refuses symlinked runtime, extension, and .codex-plugin targets with SYMLINK_REFUSED without mutating external files",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const env = sb.env();

        // 1. Symlinked <home>/runtime/reflex-cc.js
        mkdirSync(join(sb.home, "runtime"), { recursive: true });
        const ccRtTarget = join(sb.out, "outside-runtime-cc.js");
        const ccRtSentinel = "// KEEP_CC_RUNTIME\n";
        writeFileSync(ccRtTarget, ccRtSentinel, "utf8");
        const ccRtLink = join(sb.home, "runtime", "reflex-cc.js");
        symlinkSync(ccRtTarget, ccRtLink);

        const ccRtRes = await runCli(sb.repoRoot, ["init", "--host", "claude-code", "--yes", "--json"], {
          cwd: sb.repo,
          env,
        });
        assertEqual(ccRtRes.status, 1, `expected exit 1 for symlinked reflex-cc.js, got ${ccRtRes.status}`);
        assertEqual(JSON.parse(ccRtRes.stdout).errors[0]?.code, "SYMLINK_REFUSED");
        assert(lstatSync(ccRtLink).isSymbolicLink());
        assertEqual(readFileSync(ccRtTarget, "utf8"), ccRtSentinel);

        // 2. Symlinked <home>/runtime/hosts.json
        const hostsTarget = join(sb.out, "outside-runtime-hosts.json");
        const hostsSentinel = '{"keep":"runtime-hosts"}\n';
        writeFileSync(hostsTarget, hostsSentinel, "utf8");
        const hostsLink = join(sb.home, "runtime", "hosts.json");
        symlinkSync(hostsTarget, hostsLink);

        const hostsRes = await runCli(sb.repoRoot, ["init", "--host", "codex", "--yes", "--json"], {
          cwd: sb.repo,
          env,
        });
        assertEqual(hostsRes.status, 1, `expected exit 1 for symlinked runtime/hosts.json, got ${hostsRes.status}`);
        assertEqual(JSON.parse(hostsRes.stdout).errors[0]?.code, "SYMLINK_REFUSED");
        assert(lstatSync(hostsLink).isSymbolicLink());
        assertEqual(readFileSync(hostsTarget, "utf8"), hostsSentinel);

        // 3. Symlinked Pi and OMP extensions/reflex.js + symlinked extensions/ directory
        for (const host of ["pi", "omp"] as const) {
          const agentDir = host === "pi" ? sb.piAgentDir : sb.ompAgentDir;
          const extDir = join(agentDir, "extensions");
          mkdirSync(extDir, { recursive: true });
          const extTarget = join(sb.out, `outside-${host}-ext.js`);
          const extSentinel = `// KEEP_${host.toUpperCase()}_EXT\n`;
          writeFileSync(extTarget, extSentinel, "utf8");
          const extLink = join(extDir, "reflex.js");
          symlinkSync(extTarget, extLink);

          for (const extra of [["--dry-run"], ["--yes"], ["--uninstall", "--yes"]]) {
            const res = await runCli(sb.repoRoot, ["init", "--host", host, ...extra, "--json"], {
              cwd: sb.repo,
              env,
            });
            assertEqual(res.status, 1, `${host} ${extra.join(" ")} must refuse symlinked reflex.js`);
            assertEqual(JSON.parse(res.stdout).errors[0]?.code, "SYMLINK_REFUSED");
            assert(lstatSync(extLink).isSymbolicLink());
            assertEqual(readFileSync(extTarget, "utf8"), extSentinel);
          }
        }

        // Symlinked <osHome>/.pi/agent/extensions directory
        await ctx.withSandbox(async (sb2) => {
          const env2 = sb2.env();
          mkdirSync(sb2.piAgentDir, { recursive: true });
          const outsideExtDir = join(sb2.out, "outside-pi-ext-dir");
          mkdirSync(outsideExtDir, { recursive: true });
          symlinkSync(outsideExtDir, join(sb2.piAgentDir, "extensions"));

          const resDir = await runCli(sb2.repoRoot, ["init", "--host", "pi", "--yes", "--json"], {
            cwd: sb2.repo,
            env: env2,
          });
          assertEqual(resDir.status, 1);
          assertEqual(JSON.parse(resDir.stdout).errors[0]?.code, "SYMLINK_REFUSED");
          assertEqual(readdirSync(outsideExtDir).length, 0);

          // Symlinked <home>/runtime directory
          const outsideRtDir = join(sb2.out, "outside-runtime-dir");
          mkdirSync(outsideRtDir, { recursive: true });
          symlinkSync(outsideRtDir, join(sb2.home, "runtime"));
          const resRtDir = await runCli(sb2.repoRoot, ["init", "--host", "claude-code", "--yes", "--json"], {
            cwd: sb2.repo,
            env: env2,
          });
          assertEqual(resRtDir.status, 1);
          assertEqual(JSON.parse(resRtDir.stdout).errors[0]?.code, "SYMLINK_REFUSED");
          assertEqual(readdirSync(outsideRtDir).length, 0);
        });

        // 4. Symlinked .codex-plugin/plugin.json
        mkdirSync(join(sb.repo, ".codex-plugin"), { recursive: true });
        const pluginTarget = join(sb.out, "outside-plugin.json");
        const pluginSentinel = '{"keep":"codex-plugin"}\n';
        writeFileSync(pluginTarget, pluginSentinel, "utf8");
        const pluginLink = join(sb.repo, ".codex-plugin", "plugin.json");
        symlinkSync(pluginTarget, pluginLink);

        const pluginRes = await runCli(
          sb.repoRoot,
          ["init", "--host", "codex", "--plugin", "--dir", sb.repo, "--yes", "--json"],
          { cwd: sb.repo, env },
        );
        assertEqual(pluginRes.status, 1, "reflex init --host codex --plugin must refuse symlinked plugin.json");
        assertEqual(JSON.parse(pluginRes.stdout).errors[0]?.code, "SYMLINK_REFUSED");
        assert(lstatSync(pluginLink).isSymbolicLink());
        assertEqual(readFileSync(pluginTarget, "utf8"), pluginSentinel);
      });
    },
  },

  {
    id: "E2E-T5-11",
    tier: 5,
    area: 6,
    features: ["F-CLI-WEDGE-PACKS", "F-GRAMMAR-GLOB-MCP-REDOS", "F-CORE-FLOWS", "F-HOST-CC"],
    wave: "v0.2-target",
    name: "GAP-13: reflex trace matches live hooks on args.<dotpath>~ and multi---path path_glob: / outside in single-event and --trace replay",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const env = sb.env();
        sb.writeUserFile(
          "profiles.json",
          JSON.stringify({
            kinds: {
              worker: { write: [sb.repo] },
            },
          }),
        );

        sb.writeProjectFile(
          "args-flow.md",
          [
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
          ].join("\n"),
        );

        sb.writeProjectFile(
          "glob-flow.md",
          [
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
          ].join("\n"),
        );

        sb.writeProjectFile(
          "outside-guard.md",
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
        );

        // 1. Live Claude Code hook parity baseline
        const cc = createCCDriver({ sandbox: sb, sessionId: "cc-gap13" });
        await cc.sessionStart();
        const ccOpen = await cc.preToolUse("mcp__gh__pr", { action: "open" }, { toolUseId: "g1" });
        assertEqual(ccOpen.status, 0);
        assertContains(ccOpen.stdout, 'Flow args-flow, step \\"step1\\": Review PR first.');

        const ccMergeBlock = await cc.preToolUse("mcp__gh__pr", { action: "merge" }, { toolUseId: "g2" });
        assertEqual(ccMergeBlock.status, 0);
        assertContains(ccMergeBlock.stdout, '"permissionDecision":"deny"');
        assertContains(ccMergeBlock.stdout, 'Flow args-flow is at step \\"step1\\", not \\"step2\\"');

        // 2. Single-event trace: args.<dotpath>~ start + out-of-turn block against active CC session
        const traceArgsStart = await runCli(
          sb.repoRoot,
          [
            "trace",
            "--event",
            "tool",
            "--tool",
            "mcp__gh__pr",
            "--args",
            '{"action":"open"}',
            "--dir",
            sb.repo,
            "--json",
          ],
          { cwd: sb.repo, env },
        );
        assertEqual(traceArgsStart.status, 0, traceArgsStart.stderr);
        const startJson = JSON.parse(traceArgsStart.stdout) as {
          flows: Array<{ key: string; status: string; stepAfter?: string }>;
        };
        const argsStartEntry = startJson.flows.find((f) => f.key === "project/args-flow");
        assertDefined(argsStartEntry);
        assertEqual(argsStartEntry.status, "started");
        assertEqual(argsStartEntry.stepAfter, "step1");

        const traceArgsBlock = await runCli(
          sb.repoRoot,
          [
            "trace",
            "--event",
            "tool",
            "--tool",
            "mcp__gh__pr",
            "--args",
            '{"action":"merge"}',
            "--session",
            "cc-gap13",
            "--dir",
            sb.repo,
            "--json",
          ],
          { cwd: sb.repo, env },
        );
        assertEqual(traceArgsBlock.status, 0, traceArgsBlock.stderr);
        const blockJson = JSON.parse(traceArgsBlock.stdout) as {
          verdict: { flowBlock?: string };
          flows: Array<{ key: string; status: string; stepBefore?: string }>;
        };
        assertContains(blockJson.verdict.flowBlock ?? "", 'Flow args-flow is at step "step1", not "step2"');
        const argsBlockEntry = blockJson.flows.find((f) => f.key === "project/args-flow");
        assertDefined(argsBlockEntry);
        assertEqual(argsBlockEntry.status, "blocked");
        assertEqual(argsBlockEntry.stepBefore, "step1");

        // 3. Single-event trace: multi---path path_glob: start & outside=1 detection
        const traceGlobStart = await runCli(
          sb.repoRoot,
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
            sb.repo,
            "--json",
          ],
          { cwd: sb.repo, env },
        );
        assertEqual(traceGlobStart.status, 0, traceGlobStart.stderr);
        const globStartJson = JSON.parse(traceGlobStart.stdout) as {
          signal: { paths?: string[] };
          flows: Array<{ key: string; status: string; stepAfter?: string }>;
        };
        assertEqual(JSON.stringify(globStartJson.signal.paths), JSON.stringify(["docs/readme.md", "src/app.ts"]));
        const globEntry = globStartJson.flows.find((f) => f.key === "project/glob-flow");
        assertDefined(globEntry);
        assertEqual(globEntry.status, "started");
        assertEqual(globEntry.stepAfter, "step1");

        const traceOutside = await runCli(
          sb.repoRoot,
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
            sb.repo,
            "--json",
          ],
          { cwd: sb.repo, env },
        );
        assertEqual(traceOutside.status, 0, traceOutside.stderr);
        const outJson = JSON.parse(traceOutside.stdout) as {
          signal: { fields: { outside?: string }; paths?: string[] };
          verdict: { action: string; block?: string };
        };
        assertEqual(outJson.signal.fields.outside, "edit ../outside.ts");
        assertEqual(outJson.verdict.action, "block");
        assertEqual(outJson.verdict.block, "project/outside-guard");

        // 4. --trace JSONL replay parity across args.<dotpath>~, multi-path path_glob:, and outside
        const traceFile = sb.writeRepoFile(
          "gap13-trace.jsonl",
          [
            JSON.stringify({
              hook_event_name: "PreToolUse",
              tool_name: "mcp__gh__pr",
              tool_input: { action: "open" },
              tool_use_id: "t1",
            }),
            JSON.stringify({
              hook_event_name: "PreToolUse",
              tool_name: "mcp__gh__pr",
              tool_input: { action: "merge" },
              tool_use_id: "t2",
            }),
            JSON.stringify({
              event: "tool",
              tool: "edit",
              paths: ["docs/readme.md", "src/app.ts"],
            }),
            JSON.stringify({
              event: "tool",
              tool: "edit",
              paths: ["docs/readme.md", "dist/out.js"],
            }),
            JSON.stringify({
              event: "tool",
              tool: "edit",
              paths: ["src/app.ts", "../outside.ts"],
            }),
          ].join("\n") + "\n",
        );

        const replayRes = await runCli(
          sb.repoRoot,
          ["trace", "--trace", traceFile, "--kind", "worker", "--dir", sb.repo, "--json"],
          { cwd: sb.repo, env },
        );
        assertEqual(replayRes.status, 0, replayRes.stderr);
        const replayJson = JSON.parse(replayRes.stdout) as {
          summary: { events: number; flowBlocks: number };
          steps: Array<{
            signal: { paths?: string[]; fields: { outside?: string } };
            fired: Array<{ id: string; do: string }>;
            flowBlock?: string;
          }>;
        };
        assertEqual(replayJson.summary.events, 5);
        assertEqual(replayJson.summary.flowBlocks, 2);
        assertEqual(replayJson.steps[0]?.flowBlock, undefined);
        assertContains(replayJson.steps[1]?.flowBlock ?? "", 'Flow args-flow is at step "step1", not "step2"');
        assertEqual(JSON.stringify(replayJson.steps[2]?.signal.paths), JSON.stringify(["docs/readme.md", "src/app.ts"]));
        assertEqual(replayJson.steps[2]?.flowBlock, undefined);
        assertContains(replayJson.steps[3]?.flowBlock ?? "", 'Flow glob-flow is at step "step1", not "step2"');
        assertEqual(replayJson.steps[4]?.signal.fields.outside, "edit ../outside.ts");
        assert(
          replayJson.steps[4]!.fired.some((f) => f.id === "outside-guard" && f.do === "block"),
          `expected outside-guard block on step 5, got: ${JSON.stringify(replayJson.steps[4]?.fired)}`,
        );
      });
    },
  },

  {
    id: "E2E-T5-12",
    tier: 5,
    area: 5,
    features: ["F-HOST-CC", "F-HOST-CODEX", "F-HOST-PI", "F-CLI-WEDGE-PACKS", "F-GRAMMAR-GLOB-MCP-REDOS"],
    wave: "v0.2-target",
    name: "GAP-14: CC, Codex, Pi, and reflex trace agree on tool_input.paths (mixed and paths-only) for path_glob: rules, flows, ok:, and post-ask",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const env = sb.env();
        sb.writeProjectFile(
          "glob-rule.md",
          "---\non: tool\nmatch: path_glob:src/**\ndo: inject\n---\nRule hit src/**.\n",
        );
        sb.writeProjectFile(
          "glob-flow.md",
          [
            "---",
            "flow: 1",
            "start: tool tool~^edit$,path_glob:src/**",
            "---",
            "## facts",
            "tested: yes",
            "built: yes",
            "",
            "## step1",
            "when: tested=?",
            "act: tool~^edit$,path_glob:tests/**",
            "ok: path~^tests/ => tested=yes",
            "Edit tests next.",
            "",
            "## step2",
            "when: tested=yes, built=?",
            "act: tool~^edit$,path_glob:dist/**",
            "ok: path~^dist/ => built=yes",
            "Update dist next.",
            "",
            "## done",
            "when: tested=yes, built=yes",
            "terminal: done",
            "Flow done.",
            "",
          ].join("\n"),
        );

        // 1. reflex trace baseline (mixed & paths-only)
        for (const argsPayload of [
          JSON.stringify({ file_path: "docs/a.md", paths: ["src/app.ts"] }),
          JSON.stringify({ paths: ["src/only.ts"] }),
        ]) {
          const tr = await runCli(
            sb.repoRoot,
            ["trace", "--dir", sb.repo, "--event", "tool", "--tool", "Edit", "--args", argsPayload, "--json"],
            { cwd: sb.repo, env },
          );
          assertEqual(tr.status, 0, tr.stderr);
          const trJson = JSON.parse(tr.stdout) as {
            verdict: { inject: string[] };
            flows: Array<{ key: string; status: string; stepAfter?: string }>;
          };
          assert(trJson.verdict.inject.includes("project/glob-rule"), `trace missed glob-rule for ${argsPayload}`);
          const gf = trJson.flows.find((f) => f.key === "project/glob-flow");
          assertDefined(gf, `trace missed glob-flow for ${argsPayload}`);
          assertEqual(gf.status, "started");
          assertEqual(gf.stepAfter, "step1");
        }

        // 2. dist/reflex-pi.js parity (mixed & paths-only)
        for (const [label, input] of [
          ["pi-mixed", { file_path: "docs/a.md", paths: ["src/app.ts"] }],
          ["pi-only", { paths: ["src/only.ts"] }],
        ] as const) {
          const pi = await startPiDriver({ cwd: sb.repo, sandbox: sb, sessionId: label });
          await pi.emit("tool_call", { toolName: "edit", toolCallId: `${label}-1`, input });
          const res = (await pi.emit("tool_result", {
            toolName: "edit",
            toolCallId: `${label}-1`,
            input,
            isError: false,
            content: [{ type: "text", text: "ok" }],
          })) as { content?: Array<{ text?: string }> } | undefined;
          const combined = (res?.content ?? []).map((c) => c.text ?? "").join("\n");
          assertContains(combined, "Rule hit src/**.");
          assertContains(combined, 'Flow glob-flow, step "step1": Edit tests next.');
        }

        // 3. dist/reflex-cc.js parity (mixed, out-of-turn block, ok: path~, and paths-only)
        const ccMixed = createCCDriver({ sandbox: sb, sessionId: "cc-gap14-mixed" });
        await ccMixed.sessionStart();
        const ccStart = await ccMixed.preToolUse(
          "Edit",
          { file_path: "docs/a.md", paths: ["src/app.ts"] },
          { toolUseId: "c1" },
        );
        assertEqual(ccStart.status, 0);
        assertContains(ccStart.stdout, "Rule hit src/**.");
        assertContains(ccStart.stdout, 'Flow glob-flow, step \\"step1\\": Edit tests next.');

        const ccBlk = await ccMixed.preToolUse(
          "Edit",
          { file_path: "docs/a.md", paths: ["dist/out.js"] },
          { toolUseId: "c2" },
        );
        assertEqual(ccBlk.status, 0);
        assertContains(ccBlk.stdout, '"permissionDecision":"deny"');

        const ccTestPre = await ccMixed.preToolUse(
          "Edit",
          { file_path: "docs/a.md", paths: ["tests/app.test.ts"] },
          { toolUseId: "c3" },
        );
        assertEqual(ccTestPre.status, 0);
        await ccMixed.postToolUse(
          "Edit",
          { file_path: "docs/a.md", paths: ["tests/app.test.ts"] },
          { filePath: "docs/a.md", type: "update" },
          { toolUseId: "c3" },
        );
        const ccBatch = await ccMixed.postToolBatch();
        assertEqual(ccBatch.status, 0);
        assertContains(ccBatch.stdout, 'Flow glob-flow, step \\"step2\\": Update dist next.');

        const ccOnly = createCCDriver({ sandbox: sb, sessionId: "cc-gap14-only" });
        await ccOnly.sessionStart();
        const ccOnlyRes = await ccOnly.preToolUse("Edit", { paths: ["src/only.ts"] }, { toolUseId: "c4" });
        assertEqual(ccOnlyRes.status, 0);
        assertContains(ccOnlyRes.stdout, "Rule hit src/**.");
        assertContains(ccOnlyRes.stdout, 'Flow glob-flow, step \\"step1\\": Edit tests next.');

        // 4. dist/reflex-hook.js (Codex) parity (mixed, out-of-turn block exit 2, ok: path~, and paths-only)
        const cxMixed = createCodexDriver({ sandbox: sb, sessionId: "cx-gap14-mixed" });
        await cxMixed.hook("SessionStart");
        const cxStart = await cxMixed.hook("PreToolUse", {
          tool_name: "apply_patch",
          tool_input: { file_path: "docs/a.md", paths: ["src/app.ts"] },
          tool_use_id: "x1",
        });
        assertEqual(cxStart.status, 0);
        assertContains(cxStart.stdout, "Rule hit src/**.");
        assertContains(cxStart.stdout, 'Flow glob-flow, step \\"step1\\": Edit tests next.');

        const cxBlk = await cxMixed.hook("PreToolUse", {
          tool_name: "apply_patch",
          tool_input: { file_path: "docs/a.md", paths: ["dist/out.js"] },
          tool_use_id: "x2",
        });
        assertEqual(cxBlk.status, 2);
        assertContains(cxBlk.stderr, 'Flow glob-flow is at step "step1"');

        const cxTestPre = await cxMixed.hook("PreToolUse", {
          tool_name: "apply_patch",
          tool_input: { file_path: "docs/a.md", paths: ["tests/app.test.ts"] },
          tool_use_id: "x3",
        });
        assertEqual(cxTestPre.status, 0);
        const cxTestPost = await cxMixed.hook("PostToolUse", {
          tool_name: "apply_patch",
          tool_input: { file_path: "docs/a.md", paths: ["tests/app.test.ts"] },
          tool_response: { type: "update" },
          tool_use_id: "x3",
        });
        assertEqual(cxTestPost.status, 0);
        assertContains(cxTestPost.stdout, 'Flow glob-flow, step \\"step2\\": Update dist next.');

        const cxOnly = createCodexDriver({ sandbox: sb, sessionId: "cx-gap14-only" });
        await cxOnly.hook("SessionStart");
        const cxOnlyRes = await cxOnly.hook("PreToolUse", {
          tool_name: "apply_patch",
          tool_input: { paths: ["src/only.ts"] },
          tool_use_id: "x4",
        });
        assertEqual(cxOnlyRes.status, 0);
        assertContains(cxOnlyRes.stdout, "Rule hit src/**.");
        assertContains(cxOnlyRes.stdout, 'Flow glob-flow, step \\"step1\\": Edit tests next.');

        // 5. Post-ask settlement on CC with tool_input.paths
        sb.writeProjectFile("ask-edit.md", "---\non: tool\nmatch: tool~^edit$\ndo: ask\n---\nConfirm edit.\n");
        const ccAsk = createCCDriver({ sandbox: sb, sessionId: "cc-gap14-ask" });
        await ccAsk.sessionStart();
        const askPre = await ccAsk.preToolUse(
          "Edit",
          { file_path: "docs/a.md", paths: ["src/app.ts"] },
          { toolUseId: "ca1" },
        );
        assertEqual(askPre.status, 0);
        assertContains(askPre.stdout, '"permissionDecision":"ask"');
        const askPost = await ccAsk.postToolUse(
          "Edit",
          { file_path: "docs/a.md", paths: ["src/app.ts"] },
          { filePath: "docs/a.md", type: "update" },
          { toolUseId: "ca1" },
        );
        assertEqual(askPost.status, 0);
        const askBatch = await ccAsk.postToolBatch();
        assertEqual(askBatch.status, 0);
        assertContains(askBatch.stdout, 'Flow glob-flow, step \\"step1\\": Edit tests next.');
      });
    },
  },
];
