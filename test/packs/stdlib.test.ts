import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { checkFlowInventory, inspectFlow, isFlowFile } from "../../src/core/flow.ts";
import { loadReflexes } from "../../src/core/load.ts";
import { projectKey } from "../../src/core/project.ts";
import { runHook, type HookOutput } from "../../src/claude-code/hook.ts";
import { createReflexExtension } from "../../src/omp/index.ts";
import { createFlowRuntime, type FlowRuntime } from "../../src/runtime/index.ts";
import type { SessionState } from "../../src/omp/state.ts";
import type { Flow } from "../../src/types.ts";
import { makePi } from "../omp/fake-host.ts";

const REPO = join(import.meta.dir, "..", "..");
const PACKS_DIR = join(REPO, "packs");
const temps: string[] = [];
const temp = (tag: string) => {
  const dir = mkdtempSync(join(tmpdir(), `reflex-stdlib-${tag}-`));
  temps.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const FLOW_PACKS = [
  "kill-switch",
  "verify-latch",
  "tdd-rail",
  "release-subroutines",
  "delegation-contract",
  "quarantine-latch",
  "ttl-checkpoint",
  "ship-director",
];

describe("standard library packs — inventory & flow-check", () => {
  test("every pack directory contains only .md files and valid pack.json, and loads cleanly without errors", () => {
    const entries = readdirSync(PACKS_DIR).sort();
    expect(entries.length).toBeGreaterThanOrEqual(12);
    for (const pack of entries) {
      const dir = join(PACKS_DIR, pack);
      expect(statSync(dir).isDirectory()).toBe(true);
      let hasManifest = false;
      for (const file of readdirSync(dir)) {
        const full = join(dir, file);
        expect(statSync(full).isFile()).toBe(true);
        if (file === "pack.json") {
          hasManifest = true;
          const manifest = JSON.parse(readFileSync(full, "utf8")) as Record<string, unknown>;
          expect(manifest.name).toBe(pack);
          expect(typeof manifest.version).toBe("string");
          expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
          expect(typeof manifest.description).toBe("string");
          expect((manifest.description as string).trim().length).toBeGreaterThan(0);
          expect(typeof manifest.reflexMin).toBe("string");
          expect(manifest.reflexMin).toMatch(/^\d+\.\d+\.\d+/);
          expect(Array.isArray(manifest.depends)).toBe(true);
          if (pack === "ship-director") {
            expect(manifest.depends).toEqual(["tdd-rail@^0.2.0", "release-subroutines@^0.2.0"]);
            expect(manifest.pairsWithSkill).toBe("reflex-behavior-studio");
          } else {
            expect(manifest.depends).toEqual([]);
          }
          continue;
        }
        expect(file.endsWith(".md")).toBe(true);
        expect(file.toLowerCase()).not.toBe("readme.md");
      }
      expect(hasManifest).toBe(true);
    }

    const home = temp("load-home");
    const root = temp("load-root");
    // Shipped packs only: the internal fleet-release-policy pack is export-ignored (test/packs/fleet-release-policy.test.ts).
    cpSync(PACKS_DIR, join(home, "packs"), { recursive: true, filter: (p) => basename(p) !== "fleet-release-policy" });
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "pyproject.toml"), "");
    const loaded = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => false });
    expect(loaded.errors).toEqual([]);
    expect(loaded.stopped).toEqual([]);
    expect(loaded.flows.length).toBe(13);
    expect(loaded.reflexes.length).toBe(26);
    expect(loaded.packManifests?.size).toBe(12);
  });

  test("all flow stems are globally unique and pass checkFlowInventory E1-E7", () => {
    const flows: Flow[] = [];
    const stems = new Set<string>();
    for (const pack of readdirSync(PACKS_DIR).sort()) {
      const dir = join(PACKS_DIR, pack);
      for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
        const full = join(dir, file);
        const content = readFileSync(full, "utf8");
        if (!isFlowFile(content)) continue;
        const parsed = inspectFlow(content, full, "pack", true);
        if ("message" in parsed) throw new Error(`${full}: ${parsed.message}`);
        expect(stems.has(parsed.flow.id)).toBe(false);
        stems.add(parsed.flow.id);
        for (const step of parsed.flow.steps) {
          expect(step.body.length).toBeLessThanOrEqual(400);
          if (step.recap !== undefined) expect(step.recap.length).toBeLessThanOrEqual(120);
        }
        flows.push(parsed.flow);
      }
    }

    const reports = checkFlowInventory(flows);
    expect(reports.size).toBeGreaterThan(0);
    for (const [rootKey, report] of reports) {
      expect({ rootKey, errors: report.errors }).toEqual({ rootKey, errors: [] });
    }
  });

  test("scripts/flow-check.ts --scope pack exits 0 across all flow-bearing packs", () => {
    const res = Bun.spawnSync({
      cmd: ["bun", join(REPO, "scripts/flow-check.ts"), "--scope", "pack", ...FLOW_PACKS.map((p) => join(PACKS_DIR, p))],
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(`flow-check failed (${res.exitCode}):\n${res.stdout.toString()}\n${res.stderr.toString()}`);
    }
    expect(res.exitCode).toBe(0);
  });
});

describe("standard library packs — preflight and subagent guards", () => {
  test("release preflight requires whole-tree status around both build and test, including after recovery", () => {
    const flows: Flow[] = [];
    for (const rel of ["release-subroutines/preflight-check.md", "release-subroutines/pr-release-gate.md"]) {
      const full = join(PACKS_DIR, rel);
      const parsed = inspectFlow(readFileSync(full, "utf8"), full, "pack", true);
      if ("message" in parsed) throw new Error(parsed.message);
      flows.push(parsed.flow);
    }

    let calls = 0;
    const rt: FlowRuntime = createFlowRuntime({
      log: () => {},
      persist: () => {},
      notify: () => {},
      config: () => ({} as never),
      toolCalls: () => calls,
      paused: () => false,
      now: () => 1_800_000_000_000,
    });
    rt.sync(flows);

    rt.start("prompt", { text: " \t run\tpr-release-gate" });
    expect(rt.stepText()).toContain("check-tree");
    const result = (command: string, text = "", failed = false) => {
      const id = `p${++calls}`;
      expect(rt.guardTool({ tool: "bash", command }, id)).toBeUndefined();
      rt.result(id, text, failed);
    };
    for (const command of [
      "git status --porcelain -- src", "git status --porcelain -uno",
      "git status --porcelain --untracked-files=no", "git status --porcelain || true",
      "git status --porcelain | cat", "git status --porcelain; true",
      "git -C repo status --porcelain -uall", "git status --porcelain",
      "git -c status.showUntrackedFiles=no status --porcelain",
    ]) {
      result(command);
      expect(rt.stepText()).toBe("");
    }
    const status = " \tgit status --porcelain -uall";
    result(status, "?? nothing to commit");
    expect(rt.stepText()).toContain("retry-tree");
    result(status);
    expect(rt.stepText()).toContain("run-checks");
    result("cargo build --help");
    result("cargo test --help");
    result("pnpm build --dry-run");
    expect(rt.stepText()).toBe("");
    result("pnpm test");
    expect(rt.stepText()).toBe("");
    result("pnpm build");
    expect(rt.stepText()).toContain("recheck-tree");
    result("git status --porcelain -- src");
    expect(rt.stepText()).toBe("");
    result(status, "?? generated.txt");
    expect(rt.stepText()).toContain("retry-tree");
    result("git status --porcelain --untracked-files=normal");
    result("pnpm build");
    expect(rt.stepText()).toContain("run-checks");
    result("pnpm test", "1 fail", true);
    expect(rt.stepText()).toContain("retry-tree");
    result(status);
    result("pnpm check");
    expect(rt.stepText()).toContain("recheck-tree");
    result(status);
    expect(rt.stepText()).toContain("publish");
  });

  test("delegation contract checks structured OMP dispatches throughout director review", async () => {
    const home = temp("omp-delegation-home");
    cpSync(join(PACKS_DIR, "delegation-contract"), join(home, "packs", "delegation-contract"), { recursive: true });
    const prev = process.env.REFLEX_HOME;
    process.env.REFLEX_HOME = home;
    try {
      const host = makePi(temp("omp-delegation-root"));
      createReflexExtension()(host.pi);
      await host.emit("session_start", {});
      await host.emit("before_agent_start", { prompt: "run delegation-contract", systemPrompt: "" });
      const dispatch = (id: string, ...tasks: string[]) =>
        host.emit("tool_call", { toolName: "task", toolCallId: id, input: { tasks: tasks.map((task) => ({ task })) } });
      const bound = "Inspect the code.\nreflex-bind: write=none; flow=pack/subagent-checklist";
      const blocked = { block: true, reason: expect.stringContaining("require-subagent-bind") };
      expect(await dispatch("multi", bound, "Unbound sibling")).toMatchObject(blocked);
      expect(await dispatch("first", bound)).toBeUndefined();
      expect(await host.emit("tool_result", {
        toolName: "task", toolCallId: "first", content: [{ type: "text", text: "done" }], isError: false,
      })).toMatchObject({ additionalContext: expect.stringContaining('step "inspect"') });
      expect(await dispatch("second", "Do not inherit anything")).toMatchObject(blocked);
      expect(await dispatch("second-bound", bound)).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.REFLEX_HOME;
      else process.env.REFLEX_HOME = prev;
    }
  });

  test("delegation-contract blocks Claude Code unaliased Agent nested spawn in subagent-verify-rail", async () => {
    const ccHome = temp("cc-agent-home");
    const ccRoot = temp("cc-agent-root");
    cpSync(join(PACKS_DIR, "delegation-contract"), join(ccHome, "packs", "delegation-contract"), { recursive: true });
    const noGit = () => undefined;

    const hook = (hook_event_name: string, tool_name: string, tool_use_id: string, payload: Record<string, unknown> = {}) =>
      runHook(hook_event_name, JSON.stringify({
        session_id: "ag-nested", cwd: ccRoot, hook_event_name, tool_name, tool_use_id, agent_id: "worker-1", ...payload,
      }), { home: ccHome, git: noGit });
    const edit = async (id: string, file_path: string) => {
      await hook("PreToolUse", "Edit", id, { tool_input: { file_path } });
      await hook("PostToolUse", "Edit", id, { tool_response: {} });
      await hook("PostToolBatch", "", "", { tool_calls: [] });
    };
    const nested = (id: string) => hook("PreToolUse", "Agent", id, { tool_input: { prompt: "spawn nested" } });
    const denied = { hookSpecificOutput: {
      permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("subagent-forbid-nested-spawn"),
    } };
    const testCall = (id: string) => hook("PreToolUse", "Bash", id, { tool_input: { command: "bun test test/app.test.ts" } });
    const testResult = (id: string) => hook("PostToolUse", "Bash", id, { tool_response: { stdout: "1 pass" } });

    await edit("e1", "src/app.ts");
    expect(await nested("before")).toMatchObject(denied);
    expect(await testCall("stale-test")).toBeUndefined();
    await edit("e2", "src/other.ts");
    await testResult("stale-test");
    await hook("PostToolBatch", "", "", { tool_calls: [] });
    expect(await nested("after-stale-result")).toMatchObject(denied);
    expect(await testCall("fresh-test")).toBeUndefined();
    await testResult("fresh-test");
    expect(await hook("PostToolBatch", "", "", { tool_calls: [] })).toMatchObject({
      hookSpecificOutput: { additionalContext: expect.stringContaining('step "fin"') },
    });
    expect(await nested("after-fresh-result")).toBeUndefined();
  });

  test("quarantine ask-shell-in-quarantine triggers ask in Claude Code and honors confirm in OMP", async () => {
    const ccHome = temp("cc-q-home");
    const ccRoot = temp("cc-q-root");
    cpSync(join(PACKS_DIR, "quarantine-latch"), join(ccHome, "packs", "quarantine-latch"), { recursive: true });
    const noGit = () => undefined;

    await runHook("PreToolUse", JSON.stringify({
      session_id: "q1",
      cwd: ccRoot,
      hook_event_name: "PreToolUse",
      tool_name: "Edit",
      tool_input: { file_path: "migrations/001.sql" },
      tool_use_id: "e1",
    }), { home: ccHome, git: noGit });
    await runHook("PostToolUse", JSON.stringify({
      session_id: "q1",
      cwd: ccRoot,
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_input: {},
      tool_use_id: "e1",
      tool_response: {},
    }), { home: ccHome, git: noGit });

    const ccAsk = await runHook("PreToolUse", JSON.stringify({
      session_id: "q1",
      cwd: ccRoot,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git push origin feat" },
      tool_use_id: "p1",
    }), { home: ccHome, git: noGit });
    expect((ccAsk?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBe("ask");

    const ompHome = temp("omp-q-home");
    const ompRoot = temp("omp-q-root");
    cpSync(join(PACKS_DIR, "quarantine-latch"), join(ompHome, "packs", "quarantine-latch"), { recursive: true });
    const prev = process.env.REFLEX_HOME;
    process.env.REFLEX_HOME = ompHome;
    try {
      let confirms = 0;
      const host = makePi(ompRoot, { confirm: () => { confirms++; return true; } });
      let state!: SessionState;
      createReflexExtension({ observe: (s) => { state = s; } })(host.pi);
      await host.emit("session_start", {});
      await host.emit("tool_call", { toolName: "edit", toolCallId: "e1", input: { path: "migrations/001.sql" } });
      await host.emit("tool_result", { toolName: "edit", toolCallId: "e1", content: [{ type: "text", text: "ok" }], isError: false });
      const frozen = await host.emit("tool_call", { toolName: "bash", toolCallId: "w1", input: { command: "printf x > src/app.ts" } });
      expect(frozen).toMatchObject({ block: true, reason: expect.stringContaining("freeze-shell-redirection-in-quarantine") });
      expect(confirms).toBe(0);
      const res = await host.emit("tool_call", { toolName: "bash", toolCallId: "p1", input: { command: "git push origin feat" } });
      expect(confirms).toBe(1);
      expect(res).toBeUndefined();
      expect(state.sessionTools).toContain("bash git push origin feat");
    } finally {
      if (prev === undefined) delete process.env.REFLEX_HOME;
      else process.env.REFLEX_HOME = prev;
    }
  });
});
