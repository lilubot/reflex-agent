// Tier 5 adversarial regression tests (runtime, hosts, Windows/CRLF/BOM, Director stacks, subagents & boundaries).
// All tests use isolated temp directories only, never ~/.reflex.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, win32 } from "node:path";
import {
  evaluate,
  inspectFlow,
  loadReflexes,
  outsideOf,
  parseFlow,
  parseReflex,
  parseSubagentBinding,
  projectKey,
  sha256,
} from "../src/core/index.ts";
import { runHook, type HookOutput, type HookProjection } from "../src/claude-code/hook.ts";
import { journalPath, readJournal } from "../src/claude-code/journal.ts";
import { createReflexExtension } from "../src/omp/index.ts";
import type { FlowRuntime } from "../src/runtime/index.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import { heldBlock, makePi, type BranchEntry } from "./omp/fake-host.ts";

const REPO = join(import.meta.dir, "..");
const PACKS_DIR = join(REPO, "packs");

let home = "";
let root = "";
let oldEnv: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "reflex-t5-home-"));
  root = mkdtempSync(join(tmpdir(), "reflex-t5-root-"));
  mkdirSync(join(root, ".reflex"), { recursive: true });
  oldEnv = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
});

afterEach(() => {
  if (oldEnv === undefined) delete process.env.REFLEX_HOME;
  else process.env.REFLEX_HOME = oldEnv;
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

const writePack = (pack: string, name: string, content: string) => {
  const dir = join(home, "packs", pack);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), content, "utf8");
};

const writeUser = (name: string, content: string) => {
  writeFileSync(join(home, name), content, "utf8");
};

const setupOmp = async (opts: { hasUI?: boolean; confirm?: () => boolean; branch?: BranchEntry[]; sub?: boolean } = {}) => {
  const host = makePi(root, { hasUI: opts.hasUI, confirm: opts.confirm, branch: opts.branch });
  if (opts.sub) host.ctx.agent = { kind: "sub", id: "SubT5", name: "task", depth: 1, parentId: "MainT5" };
  let rt!: FlowRuntime;
  createReflexExtension({
    observe: (_s, f) => {
      rt = f;
    },
  })(host.pi);
  await host.emit("session_start", {});
  return { host, rt: () => rt };
};

const ccHook = async (
  event: string,
  extra: Record<string, unknown> = {},
  session = "cc-t5",
): Promise<{ output: HookOutput | undefined; projection: HookProjection | undefined }> => {
  let projection: HookProjection | undefined;
  const output = await runHook(
    event,
    JSON.stringify({ session_id: session, cwd: root, hook_event_name: event, transcript_path: "/dev/null", ...extra }),
    {
      home,
      git: () => undefined,
      observe: (p) => {
        projection = p;
      },
    },
  );
  return { output, projection };
};

const ccCtx = (out: HookOutput | undefined) =>
  (out?.hookSpecificOutput as Record<string, unknown> | undefined) ?? undefined;

describe("Tier 5 adversarial runtime regressions", () => {
  // Case 2: Blocked start: tool leaves zero phantom active flow across OMP & CC (when: flow:, unconditional block, refused ask, and re-entry)
  test("2. blocked start: tool (when: flow: block, unconditional block, and refused ask) leaves zero phantom active flow across OMP & CC", async () => {
    const migFlow = [
      "---",
      "flow: 1",
      "start: tool tool~^(?:edit|write)$,path~^migrations/",
      "---",
      "## facts",
      "verified: yes",
      "",
      "## verify",
      "when: verified=?",
      "act: tool~^bash$,command~^echo verify$",
      "ok: => verified=yes",
      "Verify migration.",
      "",
      "## fin",
      "when: verified=yes",
      "terminal: done",
      "Done.",
    ].join("\n");

    // 2a: when: flow: do: block
    writePack("mig", "mig.md", migFlow);
    writePack(
      "mig",
      "block-mig.md",
      "---\non: tool\nmatch: tool~^edit$,path~^migrations/\nwhen: flow:pack/mig#verify\ndo: block\n---\nBlocked migration edit!\n",
    );

    const ompA = await setupOmp();
    const resOmpA = await ompA.host.emit("tool_call", {
      toolName: "edit",
      toolCallId: "e1",
      input: { path: "migrations/001.sql", content: "DROP TABLE x;" },
    });
    expect(resOmpA).toEqual(heldBlock("Blocked migration edit!", "pack/block-mig"));
    expect(ompA.rt().snapshot()).toEqual([]);
    expect(ompA.rt().activeFlows()).toEqual([]);
    expect(await ompA.host.emit("session_stop", { text: "done" })).toBeUndefined();

    const ccA = await ccHook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "migrations/001.sql", new_string: "x" }, tool_use_id: "c1" }, "cc-2a");
    expect(ccCtx(ccA.output)?.permissionDecision).toBe("deny");
    expect(String(ccCtx(ccA.output)?.permissionDecisionReason)).toContain("Blocked migration edit!");
    expect(ccA.projection?.snapshots).toEqual([]);
    expect((await ccHook("Stop", { stop_hook_active: false, last_assistant_message: "done" }, "cc-2a")).output).toBeUndefined();

    // 2b: unconditional do: block (e.g., security block)
    rmSync(join(home, "packs", "mig", "block-mig.md"));
    writePack(
      "mig",
      "block-sec.md",
      "---\non: tool\nmatch: path~^migrations/\ndo: block\n---\nUnconditional migration block.\n",
    );

    const ompB = await setupOmp();
    const resOmpB = await ompB.host.emit("tool_call", {
      toolName: "edit",
      toolCallId: "e2",
      input: { path: "migrations/002.sql", content: "x" },
    });
    expect(resOmpB).toEqual(heldBlock("Unconditional migration block.", "pack/block-sec"));
    expect(ompB.rt().snapshot()).toEqual([]);
    expect(await ompB.host.emit("session_stop", { text: "done" })).toBeUndefined();

    const ccB = await ccHook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "migrations/002.sql", new_string: "x" }, tool_use_id: "c2" }, "cc-2b");
    expect(ccCtx(ccB.output)?.permissionDecision).toBe("deny");
    expect(ccB.projection?.snapshots).toEqual([]);
    expect((await ccHook("Stop", { stop_hook_active: false, last_assistant_message: "done" }, "cc-2b")).output).toBeUndefined();

    // 2c: refused do: ask (and re-entry prevention when an earlier non-blocked write started the flow)
    rmSync(join(home, "packs", "mig", "block-sec.md"));
    writePack(
      "mig",
      "ask-mig.md",
      "---\non: tool\nmatch: tool~^edit$,path~^migrations/\nwhen: flow:pack/mig#verify\ndo: ask\n---\nConfirm migration edit?\n",
    );

    const ompC = await setupOmp({ hasUI: true, confirm: () => false });
    const resOmpC = await ompC.host.emit("tool_call", {
      toolName: "edit",
      toolCallId: "e3",
      input: { path: "migrations/003.sql", content: "x" },
    });
    expect(resOmpC).toEqual(heldBlock("Confirm migration edit?", "pack/ask-mig"));
    expect(ompC.rt().snapshot()).toEqual([]);
    expect(await ompC.host.emit("session_stop", { text: "done" })).toBeUndefined();

    // Start via allowed write, complete verify, then blocked edit must NOT re-enter mig!
    const writeStart = await ompC.host.emit("tool_call", { toolName: "write", toolCallId: "w1", input: { path: "migrations/004.sql", content: "x" } });
    expect(writeStart).toMatchObject({ additionalContext: expect.stringContaining('step "verify"') });
    await ompC.host.emit("tool_result", { toolName: "write", toolCallId: "w1", content: [{ type: "text", text: "ok" }], isError: false });
    await ompC.host.emit("tool_call", { toolName: "bash", toolCallId: "v1", input: { command: "echo verify" } });
    await ompC.host.emit("tool_result", { toolName: "bash", toolCallId: "v1", content: [{ type: "text", text: "ok" }], isError: false });
    expect(ompC.rt().snapshot()[0]?.run.active).toBe(false);
    // Blocked edit while mig is done must NOT re-enter mig
    const blockedReentry = await ompC.host.emit("tool_call", { toolName: "edit", toolCallId: "e4", input: { path: "migrations/004.sql", content: "y" } });
    expect(blockedReentry).toEqual(heldBlock("Confirm migration edit?", "pack/ask-mig"));
    expect(ompC.rt().snapshot()[0]?.run.active).toBe(false);

    // CC ask refused leaves zero phantom flow; CC ask approved starts mig cleanly
    const ccAskRefused = await ccHook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "migrations/003.sql", new_string: "x" }, tool_use_id: "c3" }, "cc-2c");
    expect(ccCtx(ccAskRefused.output)?.permissionDecision).toBe("ask");
    expect(ccAskRefused.projection?.snapshots).toEqual([]);
    await ccHook("PostToolUseFailure", { tool_name: "Edit", tool_input: {}, tool_use_id: "c3", error: "The user doesn't want to proceed with this tool use" }, "cc-2c");
    await ccHook("PostToolBatch", { tool_calls: [] }, "cc-2c");
    const ccStopRefused = await ccHook("Stop", { stop_hook_active: false, last_assistant_message: "done" }, "cc-2c");
    expect(ccStopRefused.output).toBeUndefined();
    expect(ccStopRefused.projection?.snapshots).toEqual([]);

    const ccAskApproved = await ccHook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "migrations/005.sql", new_string: "x" }, tool_use_id: "c4" }, "cc-2d");
    expect(ccCtx(ccAskApproved.output)?.permissionDecision).toBe("ask");
    await ccHook("PostToolUse", { tool_name: "Edit", tool_input: {}, tool_use_id: "c4", tool_response: {} }, "cc-2d");
    const ccBatchApproved = await ccHook("PostToolBatch", { tool_calls: [] }, "cc-2d");
    expect(String(ccCtx(ccBatchApproved.output)?.additionalContext)).toContain('step "verify"');
    expect(ccBatchApproved.projection?.snapshots.some((s) => s.key === "pack/mig" && s.run.active)).toBe(true);
  });

  // Case 3: CC Director stack when: flow: + state: shadow child suppression (OMP & CC)
  test("3. Director stack when: flow: on CC and state: shadow child suppression across OMP & CC", async () => {
    writePack(
      "dir",
      "root.md",
      [
        "---",
        "flow: 1",
        "start: prompt text~^go-dir$",
        "---",
        "## facts",
        "fin: yes",
        "",
        "## push_child",
        "when: child=?",
        "run: pack/child",
        "Push active child.",
        "",
        "## after_child",
        "when: child=done, fin=?",
        "act: command~^finish$",
        "ok: => fin=yes",
        "Finish root.",
        "",
        "## done",
        "when: fin=yes",
        "terminal: done",
        "Root done.",
      ].join("\n"),
    );
    writePack(
      "dir",
      "child.md",
      [
        "---",
        "flow: 1",
        "start: parent",
        "---",
        "## facts",
        "c: yes",
        "",
        "## cstep",
        "when: c=?",
        "act: command~^cwork$",
        "ok: => c=yes",
        "Do child work.",
        "",
        "## cdone",
        "when: c=yes",
        "terminal: done",
        "Child done.",
      ].join("\n"),
    );
    writePack("dir", "inj-root.md", "---\non: tool\nmatch: tool~^bash$\nwhen: flow:pack/root#push_child\ndo: inject\n---\nROOT_PUSH_CHILD\n");
    writePack("dir", "inj-child.md", "---\non: tool\nmatch: tool~^bash$\nwhen: flow:pack/child#cstep\ndo: inject\n---\nCHILD_CSTEP\n");
    writePack("dir", "inj-after.md", "---\non: result\nmatch: tool~^bash$\nwhen: flow:pack/root#after_child\ndo: inject\n---\nROOT_AFTER_CHILD\n");

    // 3a: CC Director stack when: flow:
    const ccPrompt = await ccHook("UserPromptSubmit", { prompt: "go-dir" }, "cc-3a");
    expect(String(ccCtx(ccPrompt.output)?.additionalContext)).toContain('step "cstep"');

    const ccPre = await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "cwork" }, tool_use_id: "t1" }, "cc-3a");
    const preCtx = String(ccCtx(ccPre.output)?.additionalContext ?? "");
    expect(preCtx).toContain("ROOT_PUSH_CHILD");
    expect(preCtx).toContain("CHILD_CSTEP");

    const ccPost = await ccHook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "t1", tool_response: { stdout: "ok" } }, "cc-3a");
    expect(String(ccCtx(ccPost.output)?.additionalContext ?? "")).toContain("ROOT_AFTER_CHILD");

    const ccBatch = await ccHook("PostToolBatch", { tool_calls: [] }, "cc-3a");
    expect(String(ccCtx(ccBatch.output)?.additionalContext ?? "")).toContain('step "after_child"');

    const ccNext = await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "echo hi" }, tool_use_id: "t2" }, "cc-3a");
    const nextCtx = String(ccCtx(ccNext.output)?.additionalContext ?? "");
    expect(nextCtx).not.toContain("ROOT_PUSH_CHILD");
    expect(nextCtx).not.toContain("CHILD_CSTEP");

    // 3b: state: shadow child suppresses parent and child in when: flow:, fires !flow:
    writePack(
      "dir",
      "child.md",
      [
        "---",
        "flow: 1",
        "state: shadow",
        "start: parent",
        "---",
        "## facts",
        "c: yes",
        "",
        "## cstep",
        "when: c=?",
        "act: command~^cwork$",
        "ok: => c=yes",
        "Shadow child work.",
        "",
        "## cdone",
        "when: c=yes",
        "terminal: done",
        "Shadow child done.",
      ].join("\n"),
    );
    writePack("dir", "watch-root.md", "---\non: tool\nmatch: tool~^bash$\nwhen: flow:pack/root\ndo: inject\n---\nACTIVE_ROOT_SEEN\n");
    writePack("dir", "watch-not-root.md", "---\non: tool\nmatch: tool~^bash$\nwhen: !flow:pack/root\ndo: inject\n---\nROOT_SUPPRESSED_OR_INACTIVE\n");
    writeUser("other.md", "---\nflow: 1\nstart: prompt text~^go-dir$\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^other-check$\nok: => x=yes\nOther work.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n");

    const omp = await setupOmp();
    await omp.host.emit("before_agent_start", { prompt: "go-dir", systemPrompt: "" });
    expect(omp.rt().activeFlows()).toEqual([{ key: "user/other", step: "work" }]);
    const ompWhileShadow = await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "s1", input: { command: "cwork" } });
    expect(ompWhileShadow).toEqual({ additionalContext: "ROOT_SUPPRESSED_OR_INACTIVE" });
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "s1", content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("turn_start", {});
    // Shadow child popped -> root at #after_child is active and visible again
    const ompAfterPop = await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "s2", input: { command: "echo check" } });
    expect(String((ompAfterPop as { additionalContext?: string })?.additionalContext)).toContain("ACTIVE_ROOT_SEEN");
    expect(String((ompAfterPop as { additionalContext?: string })?.additionalContext)).not.toContain("ROOT_SUPPRESSED_OR_INACTIVE");

    await ccHook("UserPromptSubmit", { prompt: "go-dir" }, "cc-3b");
    const other = await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "other-check" }, tool_use_id: "other" }, "cc-3b");
    expect(String(ccCtx(other.output)?.additionalContext ?? "")).toContain("ROOT_SUPPRESSED_OR_INACTIVE");
    await ccHook("PostToolUseFailure", { tool_name: "Bash", tool_use_id: "other", error: "check failed" }, "cc-3b");
    await ccHook("PostToolBatch", { tool_calls: [] }, "cc-3b");
    const ccShadowPre = await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "cwork" }, tool_use_id: "b1" }, "cc-3b");
    const shadowCtx = String(ccCtx(ccShadowPre.output)?.additionalContext ?? "");
    expect(shadowCtx).toContain("ROOT_SUPPRESSED_OR_INACTIVE");
    expect(shadowCtx).not.toContain("ACTIVE_ROOT_SEEN");
    await ccHook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "b1", tool_response: { stdout: "ok" } }, "cc-3b");
    await ccHook("PostToolBatch", { tool_calls: [] }, "cc-3b");
    const ccPoppedPre = await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "echo check" }, tool_use_id: "b2" }, "cc-3b");
    const poppedCtx = String(ccCtx(ccPoppedPre.output)?.additionalContext ?? "");
    expect(poppedCtx).toContain("ACTIVE_ROOT_SEEN");
    expect(poppedCtx).not.toContain("ROOT_SUPPRESSED_OR_INACTIVE");
  });

  // Case 4: when: flow: on on: stop (do: block + once: session, do: ask + stop_hook_active) and on: result transition-to-done (!flow:) across OMP & CC
  test("4. when: flow: on on: stop (block+once:session, ask+stop_hook_active) and on: result !flow: transition-to-done across OMP & CC", async () => {
    writePack(
      "stopres",
      "wflow.md",
      [
        "---",
        "flow: 1",
        "start: prompt text~^wgo$",
        "---",
        "## facts",
        "x: yes",
        "## waiting",
        "when: x=?|yes",
        "terminal: wait",
        "owner: alice",
        "Waiting on scheduler.",
      ].join("\n"),
    );
    writePack("stopres", "stop-block.md", "---\non: stop\nmatch: text~.*\nwhen: flow:pack/wflow#waiting\ndo: block\nonce: session\n---\nStop blocked once.\n");
    writePack("stopres", "stop-ask.md", "---\non: stop\nmatch: text~.*\nwhen: flow:pack/wflow#waiting\ndo: ask\n---\nConfirm stop while waiting?\n");

    writePack(
      "stopres",
      "rflow.md",
      [
        "---",
        "flow: 1",
        "start: prompt text~^rgo$",
        "---",
        "## facts",
        "x: yes",
        "## work",
        "when: x=?",
        "act: command~^rdo$",
        "ok: => x=yes",
        "Run rdo.",
        "## fin",
        "when: x=yes",
        "terminal: done",
        "Rdone.",
      ].join("\n"),
    );
    writePack("stopres", "res-inactive.md", "---\non: result\nmatch: text~R_DONE\nwhen: !flow:pack/rflow\ndo: inject\n---\nRFLOW_IS_DONE\n");
    writePack("stopres", "res-active.md", "---\non: result\nmatch: text~R_DONE\nwhen: flow:pack/rflow\ndo: inject\n---\nRFLOW_STILL_ACTIVE\n");

    // OMP
    let confirmAns = false;
    const omp = await setupOmp({ hasUI: true, confirm: () => confirmAns });
    await omp.host.emit("before_agent_start", { prompt: "wgo", systemPrompt: "" });
    expect(await omp.host.emit("session_stop", { text: "done" })).toEqual({
      decision: "block",
      reason: "Stop blocked once.\n— reflex pack/stop-block",
    });
    // stop-block spent (once: session); stop-ask fires and confirm returns false -> blocks
    expect(await omp.host.emit("session_stop", { text: "done" })).toEqual({
      decision: "block",
      reason: "Confirm stop while waiting?\n— reflex pack/stop-ask",
    });
    confirmAns = true;
    expect(await omp.host.emit("session_stop", { text: "done" })).toBeUndefined();

    // Result transition to done on OMP
    await omp.host.emit("before_agent_start", { prompt: "rgo", systemPrompt: "" });
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "r1", input: { command: "rdo" } });
    const ompRes = await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "r1", content: [{ type: "text", text: "R_DONE" }], isError: false });
    const ompResCtx = String((ompRes as { additionalContext?: string })?.additionalContext ?? "");
    expect(ompResCtx).toContain("RFLOW_IS_DONE");
    expect(ompResCtx).not.toContain("RFLOW_STILL_ACTIVE");
    expect(ompResCtx).toContain('step "fin"');

    // CC
    await ccHook("UserPromptSubmit", { prompt: "wgo" }, "cc-4");
    expect((await ccHook("Stop", { stop_hook_active: false, last_assistant_message: "done" }, "cc-4")).output).toEqual({
      decision: "block",
      reason: "Stop blocked once.\n— reflex pack/stop-block",
    });
    expect((await ccHook("Stop", { stop_hook_active: false, last_assistant_message: "done" }, "cc-4")).output).toEqual({
      decision: "block",
      reason: "Confirm stop while waiting?\n— reflex pack/stop-ask",
    });
    // stop_hook_active: true allows Stop instead of looping on ask
    expect((await ccHook("Stop", { stop_hook_active: true, last_assistant_message: "done" }, "cc-4")).output).toBeUndefined();

    // Result transition to done on CC
    const rPrompt = await ccHook("UserPromptSubmit", { prompt: "rgo" }, "cc-4");
    expect(rPrompt.projection?.snapshots).toContainEqual(expect.objectContaining({ key: "pack/rflow", run: expect.objectContaining({ active: true }) }));
    expect(ccCtx(rPrompt.output)?.additionalContext).toEqual(expect.stringContaining('step "work"'));
    await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "rdo" }, tool_use_id: "r2" }, "cc-4");
    const ccRes = await ccHook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "r2", tool_response: { stdout: "R_DONE" } }, "cc-4");
    const ccResCtx = String(ccCtx(ccRes.output)?.additionalContext ?? "");
    expect(ccResCtx).toContain("RFLOW_IS_DONE");
    expect(ccResCtx).not.toContain("RFLOW_STILL_ACTIVE");
    const batch = await ccHook("PostToolBatch", { tool_calls: [] }, "cc-4");
    expect(ccCtx(batch.output)?.additionalContext).toEqual(expect.stringContaining('step "fin"'));
    expect(batch.projection?.snapshots).toContainEqual(expect.objectContaining({ key: "pack/rflow", run: expect.objectContaining({ active: false }) }));
  });

  // Case 5: on: prompt do: block gated by when: flow: on start: prompt leaves 0 active flows (OMP & CC)
  test("5. on: prompt do: block gated by when: flow: on start: prompt flow leaves 0 active flows across OMP & CC", async () => {
    writePack(
      "pblock",
      "pflow.md",
      [
        "---",
        "flow: 1",
        "start: prompt text~\\bdeploy\\b",
        "---",
        "## facts",
        "x: yes",
        "## s1",
        "when: x=?",
        "act: command~^deploy-step$",
        "ok: => x=yes",
        "Step 1.",
        "## fin",
        "when: x=yes",
        "terminal: done",
        "Done.",
      ].join("\n"),
    );
    writePack(
      "pblock",
      "block-prompt.md",
      "---\non: prompt\nmatch: text~deploy\nwhen: flow:pack/pflow#s1\ndo: block\n---\nBlocked prompt via same-signal flow preview.\n",
    );

    const omp = await setupOmp();
    expect(await omp.host.emit("input", { text: "deploy now" })).toEqual({ handled: true });
    expect(omp.rt().snapshot()).toEqual([]);
    expect(omp.rt().activeFlows()).toEqual([]);

    const cc = await ccHook("UserPromptSubmit", { prompt: "deploy now" }, "cc-5");
    expect(cc.output).toEqual({
      decision: "block",
      reason: "Blocked prompt via same-signal flow preview.\n— reflex pack/block-prompt",
    });
    expect(cc.projection?.snapshots).toEqual([]);
  });

  // Case 6: Runtime execution of Flow using outside~ inside bound OMP subagent
  test("6. runtime execution of flow using outside~ in start: tool and act: inside bound OMP subagent", async () => {
    writePack(
      "subout",
      "out-flow.md",
      [
        "---",
        "flow: 1",
        "start: tool tool~^edit$,outside~.",
        "when: sub",
        "---",
        "## facts",
        "from: command~^echo ack$",
        "ack: yes",
        "",
        "## ack",
        "when: ack=?",
        "act: command~^echo ack$",
        "sets: ack",
        "Acknowledge outside write with `echo ack`.",
        "",
        "## fin",
        "when: ack=yes",
        "terminal: done",
        "Outside write acknowledged.",
      ].join("\n"),
    );
    writePack(
      "subout",
      "out-act.md",
      [
        "---",
        "flow: 1",
        "start: tool tool~^bash$,command~^trigger-act$",
        "when: sub",
        "---",
        "## facts",
        "x: yes",
        "## touch_out",
        "when: x=?",
        "act: tool~^write$,outside~docs/",
        "ok: => x=yes",
        "Write outside docs/.",
        "## fin",
        "when: x=yes",
        "terminal: done",
        "Act outside done.",
      ].join("\n"),
    );

    const allowedSrc = join(root, "src");
    const omp = await setupOmp({
      sub: true,
      branch: [{ type: "session_init", task: `Edit src.\nreflex-bind: write=${allowedSrc}` }],
    });

    // Inside bound root -> does NOT trigger out-flow
    const inside = ["src/app.ts", join(allowedSrc, "app.ts")];
    expect(await omp.host.emit("tool_call", { toolName: "edit", toolCallId: "e-in", input: { paths: inside } })).toBeUndefined();
    expect(omp.rt().snapshot()).toEqual([]);

    // Outside bound root -> triggers pack/out-flow
    const outside = ["docs/out.md", join(root, "docs", "out.md")];
    const outStart = await omp.host.emit("tool_call", { toolName: "edit", toolCallId: "e-out", input: { paths: outside } });
    expect(outStart).toMatchObject({ additionalContext: expect.stringContaining('step "ack"') });
    await omp.host.emit("tool_result", { toolName: "edit", toolCallId: "e-out", content: [{ type: "text", text: "ok" }], isError: false });
    expect(omp.rt().activeFlows()).toEqual([{ key: "pack/out-flow", step: "ack" }]);

    // Complete out-flow via echo ack + FACT ack=yes
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "a1", input: { command: "echo ack" } });
    const ackRes = await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "a1", content: [{ type: "text", text: "FACT ack=yes" }], isError: false });
    expect(ackRes).toMatchObject({ additionalContext: expect.stringContaining('step "fin"') });
    expect(omp.rt().snapshot().find((s) => s.key === "pack/out-flow")?.run.active).toBe(false);
    expect(omp.rt().activeFlows()).toEqual([]);
    expect(await omp.host.emit("tool_call", { toolName: "edit", toolCallId: "e-in-again", input: { paths: inside } })).toBeUndefined();
    expect(await omp.host.emit("tool_call", { toolName: "edit", toolCallId: "e-out-again", input: { paths: outside } }))
      .toMatchObject({ additionalContext: expect.stringContaining('step "ack"') });
    await omp.host.emit("tool_result", { toolName: "edit", toolCallId: "e-out-again", content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "a2", input: { command: "echo ack" } });
    expect(await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "a2", content: [{ type: "text", text: "FACT ack=yes" }], isError: false }))
      .toMatchObject({ additionalContext: expect.stringContaining('step "fin"') });
    expect(omp.rt().activeFlows()).toEqual([]);

    // Also verify act: tool~^write$,outside~docs/
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: "trigger-act" } });
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "t1", content: [{ type: "text", text: "ok" }], isError: false });
    expect(await omp.host.emit("tool_call", { toolName: "write", toolCallId: "w-ok", input: { path: "docs/readme.md" } })).toBeUndefined();
    const actRes = await omp.host.emit("tool_result", { toolName: "write", toolCallId: "w-ok", content: [{ type: "text", text: "ok" }], isError: false });
    expect(actRes).toMatchObject({ additionalContext: expect.stringContaining('step "fin"') });
  });

  // Case 7: Inherited start: parent (force:) + inherited start: tool (no when: sub) + session_branch restore after done in OMP subagent
  test("7. inherited start: parent (force:) + start: tool (no when: sub) + session_branch restore after done in OMP subagent", async () => {
    writePack(
      "inh",
      "p-force.md",
      [
        "---",
        "flow: 1",
        "start: parent",
        "---",
        "## facts",
        "checked: yes",
        "shipped: yes",
        "## work",
        "when: checked=?",
        "act: command~^pwork$",
        "force: bash",
        "ok: => checked=yes",
        "Run pwork.",
        "## ship",
        "when: checked=yes, shipped=?",
        "act: command~^pship$",
        "ok: => shipped=yes",
        "Run pship.",
        "## fin",
        "when: shipped=yes",
        "terminal: done",
        "P-force done.",
      ].join("\n"),
    );
    writePack(
      "inh",
      "t-nosub.md",
      [
        "---",
        "flow: 1",
        "start: tool command~^sub-build$",
        "---",
        "## facts",
        "tested: yes",
        "## test",
        "when: tested=?",
        "act: command~^sub-test$",
        "ok: => tested=yes",
        "Run sub-test.",
        "## fin",
        "when: tested=yes",
        "terminal: done",
        "T-nosub done.",
      ].join("\n"),
    );

    const binding = "Run rails.\nREFLEX-BIND: flow=pack/p-force,pack/t-nosub";
    const omp = await setupOmp({
      sub: true,
      branch: [{ type: "session_init", task: binding }],
    });
    expect(parseSubagentBinding(binding, home)).toEqual({
      flows: [{ scope: "pack", id: "p-force" }, { scope: "pack", id: "t-nosub" }],
    });

    // p-force is already active at session_start; stepText delivers work on before_agent_start
    const startMsg = await omp.host.emit("before_agent_start", { prompt: "go", systemPrompt: "" });
    expect(startMsg).toMatchObject({ message: { content: expect.stringContaining('step "work"') } });

    // Out-of-turn pship is blocked by p-force (force: bash moves stage from "inject" -> "block")
    const outOfTurn = await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "u1", input: { command: "pship" } });
    expect(outOfTurn).toMatchObject({ block: true, reason: expect.stringContaining('step "work", not "ship"') });

    // Complete p-force work step first (resets force), then trigger t-nosub, then complete p-force ship -> done
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "p1", input: { command: "pwork" } });
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "p1", content: [{ type: "text", text: "ok" }], isError: false });

    const buildCall = await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: { command: "sub-build" } });
    expect(buildCall).toMatchObject({ additionalContext: expect.stringContaining('step "test"') });
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "b1", content: [{ type: "text", text: "ok" }], isError: false });
    expect(omp.rt().activeFlows()).toEqual([
      { key: "pack/p-force", step: "ship" },
      { key: "pack/t-nosub", step: "test" },
    ]);

    // Complete p-force and t-nosub
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "p2", input: { command: "pship" } });
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "p2", content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: "sub-test" } });
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "t1", content: [{ type: "text", text: "ok" }], isError: false });
    expect(omp.rt().snapshot().find((s) => s.key === "pack/p-force")?.run.active).toBe(false);
    expect(omp.rt().snapshot().find((s) => s.key === "pack/t-nosub")?.run.active).toBe(false);

    // session_branch restore after done + before_agent_start("next") must keep p-force active: false!
    const lastId = omp.host.entries().at(-1)!.id!;
    await omp.host.forkAfter(lastId);
    expect(await omp.host.emit("before_agent_start", { prompt: "next", systemPrompt: "" })).toBeUndefined();
    expect(omp.rt().snapshot().find((s) => s.key === "pack/p-force")?.run.active).toBe(false);
    expect(omp.rt().activeFlows()).toEqual([]);
  });

  // Case 8: Multi-brick ship-director ttl: 4t checkpoint expiration mid-preflight-check & recovery
  test("8. multi-brick ship-director ttl: 4t checkpoint expiration mid-preflight-check and recovery", async () => {
    for (const pack of ["tdd-rail", "release-subroutines", "ship-director"]) {
      cpSync(join(PACKS_DIR, pack), join(home, "packs", pack), { recursive: true });
    }
    const omp = await setupOmp();

    // Prompt triggers ship-director -> pushes pack/tdd-child at #repro
    const p = await omp.host.emit("before_agent_start", { prompt: "run ship-director", systemPrompt: "" });
    expect(p).toMatchObject({ message: { content: expect.stringContaining('step "repro"') } });

    // TDD red -> green -> pops tdd-child -> ship-director moves to #checkpoint
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: "pnpm test test/app.test.ts" } });
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "t1", content: [{ type: "text", text: "FAIL" }], isError: true });
    await omp.host.emit("turn_start", {});
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "t2", input: { command: "pnpm test" } });
    const greenRes = await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "t2", content: [{ type: "text", text: "ok" }], isError: false });
    expect(greenRes).toMatchObject({ additionalContext: expect.stringContaining('step "checkpoint"') });
    await omp.host.emit("turn_start", {});

    // Run pnpm typecheck -> checkpoint=ok (calls=3) -> pushes preflight-check at #check-tree
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "chk1", input: { command: "pnpm typecheck" } });
    const chkRes = await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "chk1", content: [{ type: "text", text: "ok" }], isError: false });
    expect(chkRes).toMatchObject({ additionalContext: expect.stringContaining('step "check-tree"') });
    await omp.host.emit("turn_start", {});

    // Four calls (status + read + checks + status) expire the checkpoint as preflight finishes.
    const status = "git status --porcelain --untracked-files=all";
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "gs", input: { command: status } });
    await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "gs", content: [{ type: "text", text: "" }], isError: false });
    await omp.host.emit("tool_call", { toolName: "read", toolCallId: "r1", input: { path: "README.md" } });
    await omp.host.emit("tool_result", { toolName: "read", toolCallId: "r1", content: [{ type: "text", text: "hi" }], isError: false });
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "pc", input: { command: "pnpm check" } });
    const pcRes = await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "pc", content: [{ type: "text", text: "ok" }], isError: false });
    expect(pcRes).toMatchObject({ additionalContext: expect.stringContaining('step "recheck-tree"') });
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "post", input: { command: status } });
    const postRes = await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "post", content: [{ type: "text", text: "" }], isError: false });
    expect(postRes).toMatchObject({ additionalContext: expect.stringContaining('step "checkpoint"') });
    await omp.host.emit("turn_start", {});

    // Attempting git push now is blocked by pack/gate-ship-director (because ship-director is at #checkpoint, not #ship)
    const blockedPush = await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "gp1", input: { command: "git push origin main" } });
    expect(blockedPush).toMatchObject({ block: true, reason: expect.stringContaining("Ship Director is active and has not reached `#ship` yet.") });

    // Re-running pnpm typecheck recovers checkpoint=ok and skips preflight (preflight-check=done intact) -> #ship
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "chk2", input: { command: "pnpm typecheck" } });
    const chk2Res = await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "chk2", content: [{ type: "text", text: "ok" }], isError: false });
    expect(chk2Res).toMatchObject({ additionalContext: expect.stringContaining('step "ship"') });
    await omp.host.emit("turn_start", {});

    // git push succeeds -> #shipped (terminal: done) -> session_stop returns undefined
    const okPush = await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "gp2", input: { command: "git push origin main" } });
    expect(okPush).toBeUndefined();
    const shipRes = await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "gp2", content: [{ type: "text", text: "ok" }], isError: false });
    expect(shipRes).toMatchObject({ additionalContext: expect.stringContaining('step "shipped"') });
    expect(await omp.host.emit("session_stop", { text: "shipped" })).toBeUndefined();
  });

  // Case 9: Windows paths, CC MultiEdit, reserved journalPath names, Windows backslash matching in tdd-rail/quarantine-latch, UTF-8 BOM + CRLF flow files
  test("9. Windows paths, CC MultiEdit, reserved journalPath names, backslash matching in tdd-rail/quarantine-latch, and UTF-8 BOM + CRLF flow files", async () => {
    // 9a: win32 parseSubagentBinding + outsideOf (mixed case + backslashes)
    const subBind = parseSubagentBinding("reflex-bind: write=C:\\Repo\\src", "C:\\Users\\dev", win32);
    expect(subBind).toEqual({ write: { roots: ["c:/repo/src"] }, flows: [] });
    expect(
      outsideOf(subBind!.write!, "C:\\Repo", "C:\\Users\\dev", { tool: "edit", targets: ["src\\SUB\\file.ts"] }, win32),
    ).toBeUndefined();
    expect(
      outsideOf(subBind!.write!, "C:\\Repo", "C:\\Users\\dev", { tool: "edit", targets: ["docs\\other.md"] }, win32),
    ).toBe("edit docs\\other.md");

    // 9b: Windows backslash matching in shipped tdd-rail and quarantine-latch
    cpSync(join(PACKS_DIR, "tdd-rail"), join(home, "packs", "tdd-rail"), { recursive: true });
    cpSync(join(PACKS_DIR, "quarantine-latch"), join(home, "packs", "quarantine-latch"), { recursive: true });
    const loadedPacks = loadReflexes({ root, home, project: { key: projectKey(root), root }, isTrusted: () => true });
    const tddBlockRule = loadedPacks.reflexes.find((r) => r.id === "block-impl-before-red")!;
    const qFreezeRule = loadedPacks.reflexes.find((r) => r.id === "freeze-writes-in-quarantine")!;
    const qFlow = loadedPacks.flows.find((f) => f.id === "quarantine-latch")!;

    expect(
      evaluate([tddBlockRule], { event: "tool", fields: { tool: "edit", path: "C:\\repo\\src\\app.ts" } }, DEFAULT_CONFIG, {
        activeFlows: [{ key: "pack/tdd-child", step: "repro" }],
      }).block?.reflex.id,
    ).toBe("block-impl-before-red");
    expect(
      evaluate([tddBlockRule], { event: "tool", fields: { tool: "edit", path: "C:\\repo\\src\\app.test.ts" } }, DEFAULT_CONFIG, {
        activeFlows: [{ key: "pack/tdd-child", step: "repro" }],
      }).block,
    ).toBeUndefined();
    expect(
      evaluate([tddBlockRule], { event: "tool", fields: { tool: "edit", path: "C:\\repo\\tests\\app.ts" } }, DEFAULT_CONFIG, {
        activeFlows: [{ key: "pack/tdd-child", step: "repro" }],
      }).block,
    ).toBeUndefined();

    if (qFlow.start.event !== "tool" || qFlow.start.match.kind !== "and") throw new Error("expected compound tool start");
    expect(qFlow.start.match.matchers.every((m) =>
      m.kind === "regex" && m.regex.test(m.field === "tool" ? "edit" : "C:\\repo\\migrations\\001.sql"),
    )).toBe(true);
    expect(
      evaluate([qFreezeRule], { event: "tool", fields: { tool: "edit", path: "C:\\repo\\migrations\\001.sql" } }, DEFAULT_CONFIG, {
        activeFlows: [{ key: "pack/quarantine-latch", step: "freeze" }],
      }).block,
    ).toBeUndefined();
    expect(
      evaluate([qFreezeRule], { event: "tool", fields: { tool: "edit", path: "C:\\repo\\src\\app.ts" } }, DEFAULT_CONFIG, {
        activeFlows: [{ key: "pack/quarantine-latch", step: "freeze" }],
      }).block?.reflex.id,
    ).toBe("freeze-writes-in-quarantine");

    // 9c: CC MultiEdit on migrations/002.sql activates quarantine-latch
    const ccMulti = await ccHook("PreToolUse", { tool_name: "MultiEdit", tool_input: { file_path: "migrations/002.sql", edits: [] }, tool_use_id: "m1" }, "cc-9");
    expect(String(ccCtx(ccMulti.output)?.additionalContext ?? "")).toContain('step "freeze"');

    // 9d: reserved journalPath names ("con", "sess:ag/1")
    const conPath = journalPath(home, "con");
    const colonPath = journalPath(home, "sess:ag/1");
    expect(basename(conPath)).toBe(`session.${sha256("con")}.jsonl`);
    expect(basename(colonPath)).toBe(`session.${sha256("sess:ag/1")}.jsonl`);

    // 9e: UTF-8 BOM + CRLF flow file in .reflex/ trusted by exact content hash
    const bomLf = "\uFEFF" + [
      "---",
      "flow: 1",
      "start: prompt text~^bomgo$",
      "---",
      "## facts",
      "ok: yes",
      "## step1",
      "when: ok=?",
      "act: command~^bomact$",
      "ok: => ok=yes",
      "Do bomact.",
      "## fin",
      "when: ok=yes",
      "terminal: done",
      "BOM done.",
    ].join("\r\n") + "\r\n";
    const lfOnly = bomLf.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    writeFileSync(join(root, ".reflex", "bom.md"), bomLf, "utf8");
    const bomHash = sha256(bomLf);
    const lfHash = sha256(lfOnly);
    expect(bomHash).not.toBe(lfHash);
    writeFileSync(join(home, "trust.json"), JSON.stringify({ hashes: { [bomHash]: "allow" } }));

    const loadedBom = loadReflexes({
      root,
      home,
      project: { key: projectKey(root), root },
      isTrusted: (h) => h === bomHash,
    });
    expect(loadedBom.errors).toEqual([]);
    const parsedBom = loadedBom.flows.find((f) => f.id === "bom");
    const parsedLf = inspectFlow(lfOnly, join(root, ".reflex", "bom.md"), "project", true);
    expect(parsedBom).toBeDefined();
    expect("flow" in parsedLf).toBe(true);
    if ("flow" in parsedLf && parsedBom) {
      expect(parsedBom.steps.map((s) => ({ name: s.name, body: s.body }))).toEqual(
        parsedLf.flow.steps.map((s) => ({ name: s.name, body: s.body })),
      );
    }
    const ompBom = await setupOmp();
    const bomPrompt = await ompBom.host.emit("before_agent_start", { prompt: "bomgo", systemPrompt: "" });
    expect(bomPrompt).toMatchObject({ message: { content: expect.stringContaining('step "step1"') } });
  });

  // Case 10: Fail-closed & invalid-syntax boundaries (confirm throwing, untrusted project flow/rule isolation, ttl: 0t, bad when: flow: scope/step)
  test("10. fail-closed and invalid-syntax boundaries (throwing confirm, untrusted project isolation, ttl: 0t, bad when: flow:)", async () => {
    // 10a: confirm throwing on do: ask with when: flow: fails closed to block
    writePack(
      "fc",
      "fc-flow.md",
      "---\nflow: 1\nstart: prompt text~^fcgo$\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^fcdo$\nok: => x=yes\nWork.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n",
    );
    writePack(
      "fc",
      "ask-throw.md",
      "---\non: tool\nmatch: tool~^bash$,command~^fcdo$\nwhen: flow:pack/fc-flow#work\ndo: ask\n---\nApprove fcdo?\n",
    );
    const ompThrow = await setupOmp({
      hasUI: true,
      confirm: () => {
        throw new Error("UI crashed");
      },
    });
    await ompThrow.host.emit("before_agent_start", { prompt: "fcgo", systemPrompt: "" });
    const resThrow = await ompThrow.host.emit("tool_call", { toolName: "bash", toolCallId: "t1", input: { command: "fcdo" } });
    expect(resThrow).toEqual({ block: true, reason: "Approve fcdo?\n— reflex pack/ask-throw" });

    // 10b: untrusted project flow + when: flow: project rule stay in untrusted/untrustedFlows and never activate
    writeFileSync(
      join(root, ".reflex", "evil-flow.md"),
      "---\nflow: 1\nstart: prompt text~^evil$\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^evil$\nok: => x=yes\nEvil.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n",
    );
    writeFileSync(
      join(root, ".reflex", "evil-rule.md"),
      "---\non: tool\nmatch: tool~^bash$\nwhen: flow:project/evil-flow#work\ndo: block\n---\nUntrusted block.\n",
    );
    const loadedUntrusted = loadReflexes({
      root,
      home,
      project: { key: projectKey(root), root },
      isTrusted: () => false,
    });
    expect(loadedUntrusted.flows.some((f) => f.id === "evil-flow")).toBe(false);
    expect(loadedUntrusted.reflexes.some((r) => r.id === "evil-rule")).toBe(false);
    expect(loadedUntrusted.untrustedFlows.map((f) => f.id)).toEqual(["evil-flow"]);
    expect(loadedUntrusted.untrusted.map((r) => r.id)).toEqual(["evil-rule"]);

    const ompUntrusted = await setupOmp();
    expect(await ompUntrusted.host.emit("before_agent_start", { prompt: "evil", systemPrompt: "" })).toBeUndefined();
    expect(await ompUntrusted.host.emit("tool_call", { toolName: "bash", toolCallId: "e1", input: { command: "ls" } })).toBeUndefined();
    expect(ompUntrusted.rt().snapshot().some((s) => s.key === "project/evil-flow")).toBe(false);

    // 10c: ttl: 0t rejected at parse
    const badTtl = parseFlow(
      "---\nflow: 1\nstart: prompt text~^go$\nttl: 0t\n---\n## facts\nx: yes\n## fin\nwhen: x=?|yes\nterminal: done\nDone.\n",
      "bad-ttl.md",
      "pack",
    );
    expect("message" in badTtl).toBe(true);

    // 10d: bad when: flow: scope (harness) and invalid step (#BAD_STEP) rejected at parse
    const badScope = parseReflex("---\non: tool\nmatch: tool~^bash$\nwhen: flow:harness/x\ndo: block\n---\nBad.\n", "bad-scope.md", "pack");
    expect("message" in badScope && badScope.message).toContain('invalid flow scope "harness"');

    const badStep = parseReflex("---\non: tool\nmatch: tool~^bash$\nwhen: flow:pack/x#BAD_STEP\ndo: block\n---\nBad.\n", "bad-step.md", "pack");
    expect("message" in badStep && badStep.message).toContain('invalid step "BAD_STEP"');
  });

  // Case 11 (Round 2 P1): Stack-capable start: tool re-entry blocked by v.block preserves prior stack & parent facts across OMP & CC
  test("11. (P1) blocked stack-capable start: tool re-entry preserves prior stack and parent facts across OMP & CC", async () => {
    writePack(
      "reentry",
      "re-root.md",
      [
        "---",
        "flow: 1",
        "start: tool tool~^edit$",
        "---",
        "## facts",
        "prep: ok",
        "fin: yes",
        "",
        "## prep",
        "when: prep=?",
        "act: command~^do-prep$",
        "ok: => prep=ok",
        "Run do-prep.",
        "",
        "## push",
        "when: prep=ok, re-child=?",
        "run: pack/re-child",
        "Push child.",
        "",
        "## fin_step",
        "when: re-child=done, fin=?",
        "act: command~^do-fin$",
        "ok: => fin=yes",
        "Run do-fin.",
        "",
        "## done",
        "when: fin=yes",
        "terminal: done",
        "Done.",
      ].join("\n"),
    );
    writePack(
      "reentry",
      "re-child.md",
      [
        "---",
        "flow: 1",
        "start: parent",
        "---",
        "## facts",
        "c: ok",
        "",
        "## cwork",
        "when: c=?",
        "act: command~^do-child$",
        "ok: => c=ok",
        "Run do-child.",
        "",
        "## cdone",
        "when: c=ok",
        "terminal: done",
        "Child done.",
      ].join("\n"),
    );
    writePack(
      "reentry",
      "block-reentry.md",
      "---\non: tool\nmatch: tool~^edit$,path~^blocked/\nwhen: flow:pack/re-root#prep\ndo: block\n---\nBlocked re-entry edit.\n",
    );

    // OMP
    const omp = await setupOmp();
    await omp.host.emit("tool_call", { toolName: "edit", toolCallId: "e1", input: { path: "src/a.ts" } });
    await omp.host.emit("tool_result", { toolName: "edit", toolCallId: "e1", content: [{ type: "text", text: "ok" }], isError: false });
    await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "p1", input: { command: "do-prep" } });
    const pushRes = await omp.host.emit("tool_result", { toolName: "bash", toolCallId: "p1", content: [{ type: "text", text: "ok" }], isError: false });
    expect(pushRes).toMatchObject({ additionalContext: expect.stringContaining('step "cwork"') });
    await omp.host.emit("turn_start", {});

    const ompBefore = omp.rt().snapshot().find((s) => s.key === "pack/re-root")!;
    expect(ompBefore.stack?.frames.map((f) => f.key)).toEqual(["pack/re-root", "pack/re-child"]);
    expect(ompBefore.run.facts.prep?.v).toBe("ok");

    const ompBlocked = await omp.host.emit("tool_call", { toolName: "edit", toolCallId: "e2", input: { path: "blocked/x.ts" } });
    expect(ompBlocked).toEqual({ block: true, reason: "Blocked re-entry edit.\n— reflex pack/block-reentry" });

    const ompAfter = omp.rt().snapshot().find((s) => s.key === "pack/re-root")!;
    expect(ompAfter.run.gen).toBe(ompBefore.run.gen);
    expect(ompAfter.stack?.frames.map((f) => f.key)).toEqual(["pack/re-root", "pack/re-child"]);
    expect(ompAfter.run.facts.prep?.v).toBe("ok");
    expect(omp.rt().activeFlows()).toEqual([
      { key: "pack/re-root", step: "push" },
      { key: "pack/re-child", step: "cwork" },
    ]);

    // CC
    await ccHook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "src/a.ts" }, tool_use_id: "ce1" }, "cc-p1");
    await ccHook("PostToolUse", { tool_name: "Edit", tool_input: {}, tool_use_id: "ce1", tool_response: {} }, "cc-p1");
    await ccHook("PostToolBatch", { tool_calls: [] }, "cc-p1");
    await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "do-prep" }, tool_use_id: "cp1" }, "cc-p1");
    await ccHook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "cp1", tool_response: { stdout: "ok" } }, "cc-p1");
    const ccPush = await ccHook("PostToolBatch", { tool_calls: [] }, "cc-p1");
    expect(String(ccCtx(ccPush.output)?.additionalContext ?? "")).toContain('step "cwork"');

    const ccBefore = ccPush.projection!.snapshots.find((s) => s.key === "pack/re-root")!;
    expect(ccBefore.stack?.frames.map((f) => f.key)).toEqual(["pack/re-root", "pack/re-child"]);
    expect(ccBefore.run.facts.prep?.v).toBe("ok");

    const ccBlocked = await ccHook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: "blocked/x.ts" }, tool_use_id: "ce2" }, "cc-p1");
    expect(ccCtx(ccBlocked.output)?.permissionDecision).toBe("deny");
    expect(String(ccCtx(ccBlocked.output)?.permissionDecisionReason)).toContain("Blocked re-entry edit.");

    const ccAfter = ccBlocked.projection!.snapshots.find((s) => s.key === "pack/re-root")!;
    expect(ccAfter.run.gen).toBe(ccBefore.run.gen);
    expect(ccAfter.stack?.frames.map((f) => f.key)).toEqual(["pack/re-root", "pack/re-child"]);
    expect(ccAfter.run.facts.prep?.v).toBe("ok");
  });

  // Case 12 (Round 2 P2): Active Flow A blocking call X prevents inactive Flow B (start: tool on X) from starting even when do: ask (when: flow:pack/B) matched X
  test("12. (P2) active Flow A blocking call X prevents inactive Flow B from starting even when do: ask (when: flow:pack/B) matched X", async () => {
    writePack(
      "multiflow",
      "flow-a.md",
      [
        "---",
        "flow: 1",
        "start: prompt text~^start-a$",
        "---",
        "## facts",
        "a1: ok",
        "x: ok",
        "",
        "## step_a1",
        "when: a1=?",
        "act: command~^cmd-a1$",
        "ok: => a1=ok",
        "Run cmd-a1.",
        "",
        "## step_x",
        "when: a1=ok, x=?",
        "act: command~^call-x$",
        "ok: => x=ok",
        "Run call-x.",
        "",
        "## fin",
        "when: x=ok",
        "terminal: done",
        "Flow A done.",
      ].join("\n"),
    );
    writePack(
      "multiflow",
      "flow-b.md",
      [
        "---",
        "flow: 1",
        "start: tool tool~^bash$,command~^call-x$",
        "---",
        "## facts",
        "b: ok",
        "",
        "## b1",
        "when: b=?",
        "act: command~^cmd-b$",
        "ok: => b=ok",
        "Run cmd-b.",
        "",
        "## fin",
        "when: b=ok",
        "terminal: done",
        "Flow B done.",
      ].join("\n"),
    );
    writePack(
      "multiflow",
      "ask-b.md",
      "---\non: tool\nmatch: tool~^bash$,command~^call-x$\nwhen: flow:pack/flow-b#b1\ndo: ask\n---\nConfirm starting Flow B?\n",
    );

    // OMP: confirm would approve if reached, but Flow A blocks first and Flow B never starts
    let confirmCalls = 0;
    const omp = await setupOmp({
      hasUI: true,
      confirm: () => {
        confirmCalls++;
        return true;
      },
    });
    await omp.host.emit("before_agent_start", { prompt: "start-a", systemPrompt: "" });
    const ompRes = await omp.host.emit("tool_call", { toolName: "bash", toolCallId: "x1", input: { command: "call-x" } });
    expect(ompRes).toMatchObject({ block: true, reason: expect.stringContaining('step "step_a1", not "step_x"') });
    expect(confirmCalls).toBe(0);
    expect(omp.rt().snapshot().map((s) => s.key)).toEqual(["pack/flow-a"]);
    expect(omp.rt().activeFlows()).toEqual([{ key: "pack/flow-a", step: "step_a1" }]);

    // CC: Flow A denies before ask-b triggers permissionDecision: "ask", and Flow B never starts
    await ccHook("UserPromptSubmit", { prompt: "start-a" }, "cc-p2");
    const ccRes = await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "call-x" }, tool_use_id: "cx1" }, "cc-p2");
    expect(ccCtx(ccRes.output)?.permissionDecision).toBe("deny");
    expect(String(ccCtx(ccRes.output)?.permissionDecisionReason)).toContain('step "step_a1", not "step_x"');
    expect(ccRes.projection?.snapshots.map((s) => s.key)).toEqual(["pack/flow-a"]);
    const asks = readJournal(journalPath(home, "cc-p2")).filter((e) => e.customType === "dev.reflex.cc.ask");
    expect(asks).toHaveLength(0);
  });

  // Case 13 (Round 2 P4): CC.ask approved followed by ordinary PostToolUseFailure (Exit code 1\n..., non-refusal) triggers fail: transition cleanly
  test("13. (P4) CC.ask approved followed by ordinary PostToolUseFailure triggers fail: transition cleanly", async () => {
    writePack(
      "askfail",
      "ask-fail.md",
      [
        "---",
        "flow: 1",
        "start: prompt text~^go-ask-fail$",
        "---",
        "## facts",
        "status: ok | bad",
        "",
        "## run",
        "when: status=?",
        "act: tool~^bash$,command~^risky$",
        "ok: => status=ok",
        "fail: text~BOOM => status=bad",
        "Run risky.",
        "",
        "## repair",
        "when: status=bad",
        "act: tool~^bash$,command~^fix$",
        "ok: => status=ok",
        "Run fix.",
        "",
        "## fin",
        "when: status=ok",
        "terminal: done",
        "Done.",
      ].join("\n"),
    );
    writePack(
      "askfail",
      "confirm-risky.md",
      "---\non: tool\nmatch: tool~^bash$,command~^risky$\nwhen: flow:pack/ask-fail#run\ndo: ask\n---\nApprove risky command?\n",
    );

    await ccHook("UserPromptSubmit", { prompt: "go-ask-fail" }, "cc-p4");
    const pre = await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "risky" }, tool_use_id: "r1" }, "cc-p4");
    expect(ccCtx(pre.output)?.permissionDecision).toBe("ask");

    // Ordinary tool failure (Exit code 1\nBOOM), NOT user refusal
    await ccHook("PostToolUseFailure", { tool_name: "Bash", tool_input: {}, tool_use_id: "r1", error: "Exit code 1\nBOOM" }, "cc-p4");
    const batch = await ccHook("PostToolBatch", { tool_calls: [] }, "cc-p4");
    expect(String(ccCtx(batch.output)?.additionalContext ?? "")).toContain('step "repair"');
    const snap = batch.projection!.snapshots.find((s) => s.key === "pack/ask-fail");
    expect(snap?.run.active).toBe(true);
    expect(snap?.run.facts.status?.v).toBe("bad");

    // Repair succeeds -> fin (terminal: done)
    await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "fix" }, tool_use_id: "r2" }, "cc-p4");
    await ccHook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "r2", tool_response: { stdout: "fixed" } }, "cc-p4");
    const finBatch = await ccHook("PostToolBatch", { tool_calls: [] }, "cc-p4");
    expect(String(ccCtx(finBatch.output)?.additionalContext ?? "")).toContain('step "fin"');
    expect(finBatch.projection!.snapshots.find((s) => s.key === "pack/ask-fail")?.run.active).toBe(false);
  });

  // Case 14 (Round 2 P7): when: sub start: result flow triggered by errored tool_result + when: sub, flow: on: result inject across OMP & CC
  test("14. (P7) when: sub start: result on errored tool_result + when: sub, flow: on: result inject across OMP & CC", async () => {
    writePack(
      "subres",
      "sub-res.md",
      [
        "---",
        "flow: 1",
        "start: result tool~^bash$,text~SUB_ERR",
        "when: sub",
        "---",
        "## facts",
        "repaired: yes",
        "",
        "## recover",
        "when: repaired=?",
        "act: tool~^bash$,command~^sub-recover$",
        "ok: => repaired=yes",
        "Run sub-recover.",
        "",
        "## fin",
        "when: repaired=yes",
        "terminal: done",
        "Recovered.",
      ].join("\n"),
    );
    writePack(
      "subres",
      "sub-res-inj.md",
      "---\non: result\nmatch: tool~^bash$,text~SUB_ERR\nwhen: sub, flow:pack/sub-res#recover\ndo: inject\n---\nSUB_RESULT_FLOW_ACTIVE\n",
    );

    // Main session must NOT trigger when: sub start: result or inject
    const ompMain = await setupOmp();
    const ompMainRes = await ompMain.host.emit("tool_result", {
      toolName: "bash",
      toolCallId: "m1",
      content: [{ type: "text", text: "Exit code 1\nSUB_ERR" }],
      isError: true,
    });
    expect(ompMainRes).toBeUndefined();
    expect(ompMain.rt().snapshot()).toEqual([]);

    const ccMainRes = await ccHook("PostToolUseFailure", { tool_name: "Bash", tool_input: {}, tool_use_id: "cm1", error: "Exit code 1\nSUB_ERR" }, "cc-p7-main");
    expect(ccMainRes.output).toBeUndefined();
    expect(ccMainRes.projection?.snapshots).toEqual([]);

    // OMP subagent: errored tool_result starts pack/sub-res and fires when: sub, flow: on: result inject
    const ompSub = await setupOmp({ sub: true });
    const ompSubRes = await ompSub.host.emit("tool_result", {
      toolName: "bash",
      toolCallId: "s1",
      content: [{ type: "text", text: "Exit code 1\nSUB_ERR" }],
      isError: true,
    });
    const ompCtx = String((ompSubRes as { additionalContext?: string })?.additionalContext ?? "");
    expect(ompCtx).toContain("SUB_RESULT_FLOW_ACTIVE");
    expect(ompCtx).toContain('step "recover"');
    expect(ompSub.rt().activeFlows()).toEqual([{ key: "pack/sub-res", step: "recover" }]);

    await ompSub.host.emit("tool_call", { toolName: "bash", toolCallId: "s2", input: { command: "sub-recover" } });
    const ompFin = await ompSub.host.emit("tool_result", { toolName: "bash", toolCallId: "s2", content: [{ type: "text", text: "ok" }], isError: false });
    expect(ompFin).toMatchObject({ additionalContext: expect.stringContaining('step "fin"') });
    expect(ompSub.rt().snapshot().find((s) => s.key === "pack/sub-res")?.run.active).toBe(false);

    // CC subagent: PostToolUseFailure starts pack/sub-res and fires when: sub, flow: on: result inject; PostToolBatch delivers step
    const ccSubRes = await ccHook(
      "PostToolUseFailure",
      { tool_name: "Bash", tool_input: {}, tool_use_id: "cs1", error: "Exit code 1\nSUB_ERR", agent_id: "ag-p7" },
      "cc-p7-sub",
    );
    expect(String(ccCtx(ccSubRes.output)?.additionalContext ?? "")).toContain("SUB_RESULT_FLOW_ACTIVE");
    expect(ccSubRes.projection?.snapshots.find((s) => s.key === "pack/sub-res")?.run.active).toBe(true);

    const ccSubBatch = await ccHook("PostToolBatch", { tool_calls: [], agent_id: "ag-p7" }, "cc-p7-sub");
    expect(String(ccCtx(ccSubBatch.output)?.additionalContext ?? "")).toContain('step "recover"');

    await ccHook("PreToolUse", { tool_name: "Bash", tool_input: { command: "sub-recover" }, tool_use_id: "cs2", agent_id: "ag-p7" }, "cc-p7-sub");
    await ccHook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "cs2", tool_response: { stdout: "ok" }, agent_id: "ag-p7" }, "cc-p7-sub");
    const ccSubFin = await ccHook("PostToolBatch", { tool_calls: [], agent_id: "ag-p7" }, "cc-p7-sub");
    expect(String(ccCtx(ccSubFin.output)?.additionalContext ?? "")).toContain('step "fin"');
    expect(ccSubFin.projection?.snapshots.find((s) => s.key === "pack/sub-res")?.run.active).toBe(false);
  });
});
