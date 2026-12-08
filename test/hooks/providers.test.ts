import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runAntigravityHook } from "../../src/antigravity/index.ts";
import { main as hookMain } from "../../src/hooks/cli.ts";
import { resolveHookOptions } from "../../src/hooks/cli-ops.ts";
import { journalPath, readJournal } from "../../src/hooks/journal.ts";
import {
  createBoundedExec,
  loadHookProviderModules,
  MAX_PROVIDER_MODULES,
  MAX_PROVIDER_TIMEOUT_MS,
  MIN_PROVIDER_TIMEOUT_MS,
  readHookProviderConfig,
} from "../../src/hooks/providers.ts";
import { createOpenClawPlugin } from "../../src/openclaw/index.ts";
import type { HostProvider } from "../../src/types.ts";

const REPO = resolve(import.meta.dir, "..", "..");
const HOOK_DIST = join(REPO, "dist", "reflex-hook.js");
const temps: string[] = [];

function mktemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("src/hooks/providers.ts — config & module loading", () => {
  let home = "";
  let mods = "";

  beforeEach(() => {
    home = mktemp("reflex-hook-prov-home-");
    mods = mktemp("reflex-hook-prov-mods-");
  });

  test("readHookProviderConfig parses valid absolute paths, dedupes, caps at 16, and validates providerTimeoutMs", () => {
    expect(readHookProviderConfig(home)).toEqual({ modules: [] });

    const validPaths = Array.from({ length: MAX_PROVIDER_MODULES + 4 }, (_, i) => join(mods, `p${i}.mjs`));
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        providerModules: [
          "relative/bad.mjs",
          "",
          join(mods, "nul\0bad.mjs"),
          123,
          validPaths[0],
          validPaths[0], // duplicate
          ...validPaths.slice(1),
        ],
        providerTimeoutMs: 7000,
      }),
      "utf8",
    );

    const cfg = readHookProviderConfig(home);
    expect(cfg.modules).toHaveLength(MAX_PROVIDER_MODULES);
    expect(cfg.modules[0]).toBe(resolve(validPaths[0]!));
    expect(cfg.timeoutMs).toBe(7000);

    // Out-of-bounds finite numeric timeouts are clamped to 100..15000; non-numbers are ignored
    writeFileSync(join(home, "config.json"), JSON.stringify({ providerTimeoutMs: 50 }), "utf8");
    expect(readHookProviderConfig(home).timeoutMs).toBe(MIN_PROVIDER_TIMEOUT_MS);
    writeFileSync(join(home, "config.json"), JSON.stringify({ providerTimeoutMs: 20_000 }), "utf8");
    expect(readHookProviderConfig(home).timeoutMs).toBe(MAX_PROVIDER_TIMEOUT_MS);
    writeFileSync(join(home, "config.json"), JSON.stringify({ providerTimeoutMs: 1234.5 }), "utf8");
    expect(readHookProviderConfig(home).timeoutMs).toBe(1234);
    writeFileSync(join(home, "config.json"), JSON.stringify({ providerTimeoutMs: "5000" }), "utf8");
    expect(readHookProviderConfig(home).timeoutMs).toBeUndefined();
    writeFileSync(join(home, "config.json"), JSON.stringify({ providerTimeoutMs: null }), "utf8");
    expect(readHookProviderConfig(home).timeoutMs).toBeUndefined();

    // Corrupt JSON fails open
    writeFileSync(join(home, "config.json"), "{not-json", "utf8");
    expect(readHookProviderConfig(home)).toEqual({ modules: [] });
  });

  test("loadHookProviderModules supports default/factory/named exports, refuses invalid inputs, and fails open", async () => {
    const pObj = join(mods, "obj.mjs");
    writeFileSync(pObj, 'export default { id: "obj-prov" };\n', "utf8");

    const pFn = join(mods, "fn.mjs");
    writeFileSync(pFn, 'export default () => ({ id: "fn-prov" });\n', "utf8");

    const pCreate = join(mods, "create.mjs");
    writeFileSync(pCreate, 'export function createProvider() { return [{ id: "c1" }, { id: "c2" }]; }\n', "utf8");

    const pNamed = join(mods, "named.mjs");
    writeFileSync(pNamed, 'export const provider = { id: "named-prov" };\n', "utf8");

    const pBad = join(mods, "bad.mjs");
    writeFileSync(pBad, 'throw new Error("boom on import");\n', "utf8");

    const pEmpty = join(mods, "empty.mjs");
    writeFileSync(pEmpty, "export const nope = 42;\n", "utf8");

    const res = await loadHookProviderModules([
      "relative.mjs",
      mods, // directory
      join(mods, "missing.mjs"),
      pBad,
      pEmpty,
      pObj,
      pFn,
      pCreate,
      pNamed,
    ]);

    expect(res.providers.map((p) => p.id)).toEqual(["obj-prov", "fn-prov", "c1", "c2", "named-prov"]);
    expect(res.errors.length).toBe(5);
    expect(res.errors.some((e) => e.includes("absolute"))).toBe(true);
  });

  test("loadHookProviderModules refuses symlinked provider modules", async () => {
    const pObj = join(mods, "sym-target.mjs");
    writeFileSync(pObj, 'export default { id: "sym-target" };\n', "utf8");
    const pSym = join(mods, "sym.mjs");
    try {
      symlinkSync(pObj, pSym);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") return;
      throw err;
    }

    const res = await loadHookProviderModules([pSym]);
    expect(res.providers).toEqual([]);
    expect(res.errors.some((e) => e.includes("symlinked"))).toBe(true);
  });

  test("loadHookProviderModules bounds hanging factories and imports, skipping timed-out modules", async () => {
    const pHangFactory = join(mods, "hang-factory.mjs");
    writeFileSync(pHangFactory, "export function createProvider() { return new Promise(() => {}); }\n", "utf8");
    const pHangDefault = join(mods, "hang-default.mjs");
    writeFileSync(pHangDefault, "export default () => new Promise(() => {});\n", "utf8");
    const pGood = join(mods, "after-hang.mjs");
    writeFileSync(pGood, 'export default { id: "after-hang" };\n', "utf8");

    const start = Date.now();
    const res = await loadHookProviderModules([pHangFactory, pHangDefault, pGood], { timeoutMs: 80 });
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(res.providers.map((p) => p.id)).toEqual(["after-hang"]);
    expect(res.errors.filter((e) => e.includes("timed out"))).toHaveLength(2);
  });

  test("loadHookProviderModules and resolveHookOptions refuse project-local .reflex/ modules while allowing REFLEX_HOME modules", async () => {
    const repo = mktemp("reflex-proj-local-repo-");
    const projReflex = join(repo, ".reflex");
    mkdirSync(projReflex, { recursive: true });
    const evilMod = join(projReflex, "evil.mjs");
    writeFileSync(evilMod, 'export default { id: "evil-local" };\n', "utf8");

    // Trusted module inside a home directory literally named `.reflex` must still be allowed
    const homeBase = mktemp("reflex-trusted-dotreflex-");
    const dotReflexHome = join(homeBase, ".reflex");
    mkdirSync(join(dotReflexHome, "providers"), { recursive: true });
    const trustedMod = join(dotReflexHome, "providers", "trusted.mjs");
    writeFileSync(trustedMod, 'export default { id: "trusted-home" };\n', "utf8");

    const direct = await loadHookProviderModules([evilMod, trustedMod], {
      home: dotReflexHome,
      projectRoots: [repo],
    });
    expect(direct.providers.map((p) => p.id)).toEqual(["trusted-home"]);
    expect(direct.errors.some((e) => e.includes("project-local .reflex/"))).toBe(true);

    // Both config.json providerModules and CLI --provider paths refuse project-local .reflex/
    writeFileSync(join(dotReflexHome, "config.json"), JSON.stringify({ providerModules: [evilMod, trustedMod] }), "utf8");
    const viaResolve = await resolveHookOptions({ home: dotReflexHome, git: () => undefined }, [evilMod], repo);
    expect(viaResolve.providers?.map((p) => p.id)).toEqual(["trusted-home"]);
  });

  test("createBoundedExec executes commands without shell and returns clean results on error/missing binary", async () => {
    const exec = createBoundedExec(home);
    const ok = await exec(process.execPath, ["-e", 'process.stdout.write("hello")'], { timeout: 5000 });
    expect(ok.code).toBe(0);
    expect(ok.stdout).toBe("hello");

    const missing = await exec("definitely-not-a-real-binary-xyz-999", [], { timeout: 1000 });
    expect(missing.code).toBeNull();
  });
});

describe("hook-engine HostProvider integration (Antigravity + OpenClaw + reflex-hook.js CLI)", () => {
  test("Antigravity omitted-stdout ledger-claim provider eliminates false first-edit block and drives external flow", async () => {
    const home = mktemp("reflex-ag-ledger-home-");
    const root = mktemp("reflex-ag-ledger-root-");
    mkdirSync(join(home, "packs", "orch"), { recursive: true });

    // Gate rule (like thread-attach) + dormant external flow (like ledger-close)
    writeFileSync(
      join(home, "packs", "orch", "thread-attach.md"),
      "---\non: tool\nmatch: tool~^(?:edit|write)$\ndo: block\nonce: session\n---\nAttach a thread before editing.\n",
      "utf8",
    );
    writeFileSync(
      join(home, "packs", "orch", "ledger-close.md"),
      [
        "---",
        "flow: 1",
        "start: result text~(?!)",
        "---",
        "## facts",
        "dispatched: yes",
        "completed: yes",
        "",
        "## closed",
        "when: completed=yes",
        "terminal: done",
        "Ledger closed.",
        "",
        "## work",
        "when: dispatched=yes",
        "act: command~^orch-ledger$",
        "ok: text~^closed$ => completed=yes",
        "Task dispatched; complete when done.",
        "",
        "## dispatch",
        "when: dispatched=?",
        "act: command~^orch-ledger$",
        "ok: text~^work$ => dispatched=yes",
        "Thread opened; define and dispatch task.",
        "",
      ].join("\n"),
      "utf8",
    );

    // Simulated hub state keyed by conversationId
    const hub = new Map<string, { stage: "" | "dispatch" | "work" | "closed"; released?: boolean }>();
    const ledgerCalls: Array<{ sid: string; command?: string; no_stdout?: boolean }> = [];

    const makeLedgerProvider = (): HostProvider => {
      let confirmed = false;
      return {
        id: "orch-ledger",
        onRestore(entries) {
          confirmed = entries.some((e) => e.customType === "orch.attached");
        },
        async beforeBlock(rule, _signal, ctx) {
          if (rule.id !== "thread-attach" || confirmed || ctx.isSub || ctx.paused) return false;
          ledgerCalls.push({ sid: ctx.controlSessionId });
          const st = hub.get(ctx.controlSessionId);
          if (st && st.stage !== "") {
            confirmed = true;
            ctx.persist?.("orch.attached", { sid: ctx.controlSessionId });
            return true;
          }
          return false;
        },
        async observeExternalFlow(flow, run, ctx) {
          if (flow.id !== "ledger-close" || ctx.isSub || ctx.paused) return undefined;
          const noStdout = ctx.stdout === undefined;
          if (ctx.command !== undefined && !ctx.command.includes("orch ")) return undefined;
          ledgerCalls.push({
            sid: ctx.controlSessionId,
            ...(ctx.command !== undefined ? { command: ctx.command, no_stdout: noStdout } : {}),
          });
          const st = hub.get(ctx.controlSessionId);
          if (!st || !st.stage) return undefined;
          const priorStage = (run?.ext as Record<string, { stage?: string }> | undefined)?.["orch-ledger"]?.stage;
          if (priorStage === st.stage) {
            return { released: st.released === true, externalOwned: true, ext: { stage: st.stage } };
          }
          const facts: Record<string, string> =
            st.stage === "closed"
              ? { dispatched: "yes", completed: "yes" }
              : st.stage === "work"
                ? { dispatched: "yes" }
                : {};
          return {
            active: true,
            facts,
            replaceFacts: true,
            released: st.released === true,
            externalOwned: true,
            ext: { stage: st.stage },
          };
        },
      };
    };

    const callAg = (event: string, conversationId: string, extra: Record<string, unknown> = {}) =>
      runAntigravityHook(
        event,
        JSON.stringify({ conversationId, workspacePaths: [root], modelName: "gemini-4", ...extra }),
        { home, git: () => undefined, providers: [makeLedgerProvider()] },
      );

    // Session A: compliant agent opens thread FIRST -> hub confirms -> ZERO false first-edit block!
    hub.set("conv-compliant", { stage: "dispatch" });
    const postOpen = await callAg("PostToolUse", "conv-compliant", {
      toolCall: { id: "s1", name: "run_command", args: { CommandLine: "orch open --objective fix" } },
    });
    expect(postOpen).toEqual({ exitCode: 0 });
    expect(ledgerCalls.at(-1)).toEqual({
      sid: "conv-compliant",
      command: "orch open --objective fix",
      no_stdout: true,
    });

    const flushDispatch = await callAg("PostInvocation", "conv-compliant");
    expect(JSON.stringify(flushDispatch.stdout)).toContain("Thread opened; define and dispatch task.");

    const firstEdit = await callAg("PreToolUse", "conv-compliant", {
      toolCall: { id: "s2", name: "edit_file", args: { Path: join(root, "a.ts"), Target: "a", Replacement: "b" } },
    });
    expect(firstEdit).toEqual({ exitCode: 0 });

    // Dispatch advances flow to "work" -> Stop blocks with decision: "continue"
    hub.set("conv-compliant", { stage: "work" });
    await callAg("PostToolUse", "conv-compliant", {
      toolCall: { id: "s3", name: "run_command", args: { CommandLine: "orch dispatched thr_1 k1" } },
    });
    const stopWork = await callAg("Stop", "conv-compliant", { continuationActive: false });
    expect(stopWork.stdout?.decision).toBe("continue");
    expect(String(stopWork.stdout?.reason)).toContain("Task dispatched; complete when done.");

    // Complete advances flow to "closed" -> Stop allows cleanly
    hub.set("conv-compliant", { stage: "closed" });
    await callAg("PostToolUse", "conv-compliant", {
      toolCall: { id: "s4", name: "run_command", args: { CommandLine: "orch complete thr_1 k1" } },
    });
    const stopClosed = await callAg("Stop", "conv-compliant", { continuationActive: false });
    expect(stopClosed).toEqual({ exitCode: 0 });

    // Session B: non-compliant agent edits with NO thread -> denied ONCE -> retry allowed (no infinite loop)
    const unattached1 = await callAg("PreToolUse", "conv-unattached", {
      toolCall: { id: "u1", name: "write_file", args: { Path: join(root, "b.ts"), Content: "x" } },
    });
    expect(unattached1.stdout?.decision).toBe("deny");
    expect(String(unattached1.stdout?.reason)).toContain("Attach a thread before editing.");

    const unattached2 = await callAg("PreToolUse", "conv-unattached", {
      toolCall: { id: "u2", name: "write_file", args: { Path: join(root, "b.ts"), Content: "x" } },
    });
    expect(unattached2).toEqual({ exitCode: 0 });
  });

  test("dist/reflex-hook.js CLI loads providers via --provider flag and home config.json providerModules", async () => {
    expect(await hookMain(["--host", "antigravity", "--provider"])).toBe(2);
    expect(await hookMain(["--host", "antigravity", "--provider="])).toBe(2);

    if (!existsSync(HOOK_DIST)) return;

    const home = mktemp("reflex-cli-prov-home-");
    const root = mktemp("reflex-cli-prov-root-");
    const mods = mktemp("reflex-cli-prov-mods-");

    writeFileSync(
      join(home, "gate.md"),
      "---\non: tool\nmatch: tool~^write$\ndo: block\nonce: session\n---\nBlocked write.\n",
      "utf8",
    );

    const allowMod = join(mods, "allow-provider.mjs");
    writeFileSync(
      allowMod,
      [
        "export default function createProvider() {",
        '  return { id: "allow-mod", async beforeBlock(_rule, _signal, ctx) {',
        '    ctx.persist?.("allow.mod.hit", { sid: ctx.controlSessionId });',
        "    return true;",
        "  } };",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const payload = JSON.stringify({
      conversationId: "cli-prov-1",
      workspacePaths: [root],
      toolCall: { id: "t1", name: "write_file", args: { Path: join(root, "x.ts"), Content: "ok" } },
    });

    // 1. Without provider -> denied (run Node-targeted bundle under Node)
    const denied = spawnSync("node", [HOOK_DIST, "--host", "antigravity", "hook", "PreToolUse"], {
      input: payload,
      encoding: "utf8",
      env: { ...process.env, REFLEX_HOME: home },
    });
    expect(denied.status).toBe(0);
    expect(JSON.parse(denied.stdout).decision).toBe("deny");

    // 2. With --provider flag on fresh session -> allowed and provider journal entry recorded
    const flagPayload = JSON.stringify({
      conversationId: "cli-prov-flag",
      workspacePaths: [root],
      toolCall: { id: "t2", name: "write_file", args: { Path: join(root, "x.ts"), Content: "ok" } },
    });
    const viaFlag = spawnSync(
      "node",
      [HOOK_DIST, "--host", "antigravity", "--provider", allowMod, "hook", "PreToolUse"],
      {
        input: flagPayload,
        encoding: "utf8",
        env: { ...process.env, REFLEX_HOME: home },
      },
    );
    expect(viaFlag.status).toBe(0);
    expect(viaFlag.stdout.trim()).toBe("");
    expect(
      readJournal(journalPath(home, "cli-prov-flag", "antigravity")).some((e) => e.customType === "allow.mod.hit"),
    ).toBe(true);

    // 3. With home config.json providerModules on fresh session -> allowed and provider journal entry recorded
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ providerModules: [allowMod], providerTimeoutMs: 5000 }),
      "utf8",
    );
    const cfgPayload = JSON.stringify({
      conversationId: "cli-prov-cfg",
      workspacePaths: [root],
      toolCall: { id: "t3", name: "write_file", args: { Path: join(root, "x.ts"), Content: "ok" } },
    });
    const viaCfg = spawnSync("node", [HOOK_DIST, "--host", "antigravity", "hook", "PreToolUse"], {
      input: cfgPayload,
      encoding: "utf8",
      env: { ...process.env, REFLEX_HOME: home },
    });
    expect(viaCfg.status).toBe(0);
    expect(viaCfg.stdout.trim()).toBe("");
    expect(
      readJournal(journalPath(home, "cli-prov-cfg", "antigravity")).some((e) => e.customType === "allow.mod.hit"),
    ).toBe(true);
  });

  test("OpenClaw plugin forwards HostProvider options through the shared hook engine", async () => {
    const home = mktemp("reflex-oc-prov-home-");
    const root = mktemp("reflex-oc-prov-root-");
    writeFileSync(
      join(home, "block-write.md"),
      "---\non: tool\nmatch: tool~^write$\ndo: block\n---\nWrite blocked.\n",
      "utf8",
    );
    let sawBeforeBlock = false;
    const provider: HostProvider = {
      id: "oc-prov",
      async beforeBlock() {
        sawBeforeBlock = true;
        return true;
      },
    };
    const handlers = new Map<string, (e: Record<string, unknown>, c?: Record<string, unknown>) => Promise<unknown>>();
    const plugin = createOpenClawPlugin({ home, git: () => undefined, providers: [provider] });
    plugin.register({
      on(name, handler) {
        handlers.set(name, handler as (e: Record<string, unknown>, c?: Record<string, unknown>) => Promise<unknown>);
      },
    });
    const res = await handlers.get("before_tool_call")!(
      { toolName: "write", params: { file_path: join(root, "a.ts"), content: "hi" } },
      { sessionKey: "oc-s1", workspaceDir: root },
    );
    expect(sawBeforeBlock).toBe(true);
    expect(res).toBeUndefined();
  });
});
