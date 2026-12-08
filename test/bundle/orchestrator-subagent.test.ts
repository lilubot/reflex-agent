import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildAgentBundle, BundleError, inspectAgentBundle, verifyAgentBundle } from "../../src/bundle/index.ts";
import { antigravityDialect } from "../../src/antigravity/adapter.ts";
import { codexDialect } from "../../src/codex/adapter.ts";
import { hermesDialect } from "../../src/hermes/adapter.ts";
import { runHookInput } from "../../src/hooks/engine.ts";
import { openclawDialect } from "../../src/openclaw/adapter.ts";
import { skipWithoutBuild } from "../built-artifact.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const DIST_DIR = join(REPO_ROOT, "dist");

const temps: string[] = [];
const tempDir = (tag: string): string => {
  const d = mkdtempSync(join(tmpdir(), `reflex-orch-sub-${tag}-`));
  temps.push(d);
  return d;
};

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function createOrchestratorBlueprint(dir: string, extraAgents: { file: string; name: string }[] = []): void {
  mkdirSync(join(dir, "persona"), { recursive: true });
  mkdirSync(join(dir, "agents"), { recursive: true });
  mkdirSync(join(dir, "skills", "review"), { recursive: true });
  mkdirSync(join(dir, "packs", "core"), { recursive: true });
  mkdirSync(join(dir, "packs", "coord"), { recursive: true });
  mkdirSync(join(dir, "packs", "review"), { recursive: true });

  writeFileSync(join(dir, "persona", "SOUL.md"), "# Coordinator Agent\n\nDelegate specialized work to pinned role subagents.\n", "utf8");
  writeFileSync(
    join(dir, "agents", "reviewer.md"),
    "---\nname: reviewer\ndescription: Restricted review subagent.\n---\nYou are a pinned reviewer subagent.\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "agents", "observer.md"),
    "---\nname: observer\ndescription: Read-only audit subagent.\n---\nYou are a read-only observer subagent.\n",
    "utf8",
  );
  const agentFiles = ["agents/reviewer.md", "agents/observer.md"];
  for (const extra of extraAgents) {
    writeFileSync(join(dir, "agents", extra.file), `---\nname: ${extra.name}\n---\nExtra agent.\n`, "utf8");
    agentFiles.push(`agents/${extra.file}`);
  }

  writeFileSync(
    join(dir, "profiles.json"),
    JSON.stringify(
      {
        kinds: {
          coordinator: {
            write: ["$ROOT/workspace/state"],
            packs: ["core", "coord"],
          },
          reviewer: {
            write: ["$ROOT/workspace/reports"],
            packs: ["core", "review"],
            flows: ["pack/review-rail"],
          },
          observer: {
            write: "none",
            packs: ["core"],
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  writeFileSync(
    join(dir, "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: Review procedure.\n---\n# Review Procedure\n\nInspect inputs and write report to workspace/reports/.\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "packs", "core", "pack.json"),
    JSON.stringify({ name: "core", version: "1.0.0", description: "Core role boundaries.", reflexMin: "0.2.0", depends: [] }, null, 2),
    "utf8",
  );
  writeFileSync(
    join(dir, "packs", "core", "block-outside.md"),
    "---\non: tool\nmatch: outside~(?:^|\\n)(?:edit|write|ast_edit|bash)\\s\ndo: block\n---\nBlocked by role profile write boundary.\n",
    "utf8",
  );

  writeFileSync(
    join(dir, "packs", "coord", "pack.json"),
    JSON.stringify(
      { name: "coord", version: "1.0.0", description: "Coordinator dispatch contract.", reflexMin: "0.2.0", depends: ["core@^1.0.0"] },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(dir, "packs", "coord", "require-pinned-subagent.md"),
    [
      "---",
      "on: tool",
      "match: tool~^(?:Agent|Task|task)$",
      "unless: args.subagent_type~^(?:reviewer|observer)$",
      "when: kind:coordinator",
      "do: block",
      "---",
      "Coordinator must dispatch a pinned role subagent (`reviewer` or `observer`). Generic unpinned subagents are blocked.",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(dir, "packs", "review", "pack.json"),
    JSON.stringify(
      {
        name: "review",
        version: "1.0.0",
        description: "Pinned reviewer workflow rail.",
        reflexMin: "0.2.0",
        depends: ["core@^1.0.0"],
        pairsWithSkill: "review",
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(dir, "packs", "review", "review-rail.md"),
    [
      "---",
      "flow: 1",
      "start: parent",
      "---",
      "## facts",
      "skill_read: yes",
      "report_written: yes",
      "",
      "## done",
      "when: report_written=yes",
      "terminal: done",
      "Review rail completed.",
      "",
      "## load-skill",
      "when: skill_read=?",
      "act: tool~^read$,path_glob:**/skills/review/SKILL.md",
      "ok: => skill_read=yes",
      "Read .claude/skills/review/SKILL.md before writing a review report.",
      "",
      "## write-report",
      "when: skill_read=yes, report_written=?",
      "act: tool~^(?:write|edit)$,path_glob:**/workspace/reports/**",
      "ok: => report_written=yes",
      "Write the review report under workspace/reports/.",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(dir, "agent.json"),
    JSON.stringify(
      {
        schema: "reflex.agent",
        version: 1,
        name: "orch-demo",
        displayName: "Orchestrator Demo Bundle",
        description: "Generic orchestrator dispatching role-pinned subagents.",
        reflexMin: "0.2.0",
        defaultKind: "coordinator",
        hosts: ["claude-code"],
        persona: "persona/SOUL.md",
        profiles: "profiles.json",
        skills: [{ id: "review", path: "skills/review/SKILL.md" }],
        packs: ["packs/core", "packs/coord", "packs/review"],
        agents: agentFiles,
        workspaceDirs: ["workspace/state", "workspace/reports", "workspace/drafts"],
      },
      null,
      2,
    ),
    "utf8",
  );
}

function runBundledHook(
  bundleDir: string,
  event: string,
  payload: Record<string, unknown>,
  envOverride: Record<string, string | undefined> = {},
): Record<string, unknown> | undefined {
  const args = [".reflex-home/runtime/reflex-cc.js", "--home", ".reflex-home", "--kind", "coordinator", "hook", event];
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.REFLEX_HOME;
  delete env.REFLEX_KIND;
  delete env.REFLEX_PAUSED;
  for (const [k, v] of Object.entries(envOverride)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const stdout = execFileSync(process.execPath, args, {
    cwd: bundleDir,
    env,
    input: JSON.stringify({ cwd: bundleDir, ...payload }),
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  }).trim();
  return stdout ? (JSON.parse(stdout) as Record<string, unknown>) : undefined;
}

describe.skipIf(skipWithoutBuild())("Orchestrator -> role-pinned subagent workflow", () => {
  test("coordinator is restricted to approved subagent_type dispatches, and subagents pin to agent_type with profile flows and SubagentStop gating", async () => {
    const src = tempDir("src");
    const bundleDir = tempDir("out");
    createOrchestratorBlueprint(src);

    await buildAgentBundle({ source: src, outDir: bundleDir, distDir: DIST_DIR, force: true });
    expect(verifyAgentBundle(bundleDir).ok).toBe(true);
    expect(inspectAgentBundle(bundleDir).agents).toEqual(["reviewer", "observer"]);

    const session = "orch-s1";

    // 1. Coordinator cannot write to workspace/reports (outside its $ROOT/workspace/state write root)
    const coordBadWrite = runBundledHook(bundleDir, "PreToolUse", {
      session_id: session,
      tool_use_id: "m1",
      tool_name: "Write",
      tool_input: { file_path: join(bundleDir, "workspace", "reports", "direct.md"), content: "nope" },
    });
    expect((coordBadWrite?.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).toBe("deny");

    // 2. Coordinator is BLOCKED from spawning an unpinned generic subagent
    const badDispatch = runBundledHook(bundleDir, "PreToolUse", {
      session_id: session,
      tool_use_id: "m2",
      tool_name: "Agent",
      tool_input: { subagent_type: "general-purpose", prompt: "Do everything" },
    });
    expect((badDispatch?.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).toBe("deny");
    expect((badDispatch?.hookSpecificOutput as { permissionDecisionReason?: string } | undefined)?.permissionDecisionReason).toContain(
      "pinned role subagent",
    );

    // 3. Coordinator is ALLOWED to dispatch pinned `reviewer` subagent
    const goodDispatch = runBundledHook(bundleDir, "PreToolUse", {
      session_id: session,
      tool_use_id: "m3",
      tool_name: "Agent",
      tool_input: { subagent_type: "reviewer", prompt: "Review module X" },
    });
    expect(goodDispatch).toBeUndefined();

    // 4. SubagentStart pins `ag-rev-1` to `reviewer` (overriding parent REFLEX_KIND=coordinator and --kind coordinator),
    //    auto-activates `pack/review-rail`, and delivers step 1 immediately!
    const subStart = runBundledHook(
      bundleDir,
      "SubagentStart",
      { session_id: session, agent_id: "ag-rev-1", agent_type: "reviewer" },
      { REFLEX_KIND: "coordinator" },
    );
    const subStartCtx = (subStart?.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext ?? "";
    expect(subStartCtx).toContain('Flow review-rail, step "load-skill"');
    expect(subStartCtx).toContain(".claude/skills/review/SKILL.md");

    // 5. Subsequent PreToolUse WITHOUT agent_type stays pinned to `reviewer` (via persisted subkind):
    //    - writing workspace/drafts/ is DENIED by reviewer's $ROOT/workspace/reports write root
    const revOutWrite = runBundledHook(
      bundleDir,
      "PreToolUse",
      {
        session_id: session,
        agent_id: "ag-rev-1",
        tool_use_id: "r1",
        tool_name: "Write",
        tool_input: { file_path: join(bundleDir, "workspace", "drafts", "bad.md"), content: "bad" },
      },
      { REFLEX_KIND: "coordinator" },
    );
    expect((revOutWrite?.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).toBe("deny");

    //    - writing workspace/reports/ BEFORE reading skill is DENIED out-of-turn by review-rail
    const revEarlyReport = runBundledHook(
      bundleDir,
      "PreToolUse",
      {
        session_id: session,
        agent_id: "ag-rev-1",
        tool_use_id: "r2",
        tool_name: "Write",
        tool_input: { file_path: join(bundleDir, "workspace", "reports", "r1.md"), content: "# Report" },
      },
      { REFLEX_KIND: "coordinator" },
    );
    expect((revEarlyReport?.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).toBe("deny");

    //    - Premature SubagentStop is BLOCKED until review-rail completes
    const earlySubStop = runBundledHook(
      bundleDir,
      "SubagentStop",
      { session_id: session, agent_id: "ag-rev-1", last_assistant_message: "Finished early." },
      { REFLEX_KIND: "coordinator" },
    );
    expect(earlySubStop?.decision).toBe("block");
    expect(String(earlySubStop?.reason)).toContain(".claude/skills/review/SKILL.md");

    // 6. Subagent reads skill -> advances review-rail to write-report
    const skillPath = join(bundleDir, ".claude", "skills", "review", "SKILL.md");
    expect(
      runBundledHook(bundleDir, "PreToolUse", {
        session_id: session,
        agent_id: "ag-rev-1",
        tool_use_id: "r3",
        tool_name: "Read",
        tool_input: { file_path: skillPath },
      }),
    ).toBeUndefined();
    runBundledHook(bundleDir, "PostToolUse", {
      session_id: session,
      agent_id: "ag-rev-1",
      tool_use_id: "r3",
      tool_name: "Read",
      tool_input: { file_path: skillPath },
      tool_response: { file: { content: readFileSync(skillPath, "utf8") } },
    });
    const revBatch = runBundledHook(bundleDir, "PostToolBatch", { session_id: session, agent_id: "ag-rev-1" });
    expect((revBatch?.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext ?? "").toContain(
      'Flow review-rail, step "write-report"',
    );

    // 7. Subagent writes report inside $ROOT/workspace/reports -> completes review-rail -> SubagentStop ALLOWED!
    const reportPath = join(bundleDir, "workspace", "reports", "r1.md");
    expect(
      runBundledHook(bundleDir, "PreToolUse", {
        session_id: session,
        agent_id: "ag-rev-1",
        tool_use_id: "r4",
        tool_name: "Write",
        tool_input: { file_path: reportPath, content: "# Final Report" },
      }),
    ).toBeUndefined();
    runBundledHook(bundleDir, "PostToolUse", {
      session_id: session,
      agent_id: "ag-rev-1",
      tool_use_id: "r4",
      tool_name: "Write",
      tool_input: { file_path: reportPath, content: "# Final Report" },
      tool_response: { filePath: reportPath, type: "create" },
    });
    runBundledHook(bundleDir, "PostToolBatch", { session_id: session, agent_id: "ag-rev-1" });

    const finalSubStop = runBundledHook(bundleDir, "SubagentStop", {
      session_id: session,
      agent_id: "ag-rev-1",
      last_assistant_message: "Review complete.",
    });
    expect(finalSubStop).toBeUndefined();

    // 8. Sibling read-only `observer` subagent is isolated and pinned to `write: none`
    runBundledHook(bundleDir, "SubagentStart", { session_id: session, agent_id: "ag-obs-1", agent_type: "observer" });
    expect(
      runBundledHook(bundleDir, "PreToolUse", {
        session_id: session,
        agent_id: "ag-obs-1",
        tool_use_id: "o1",
        tool_name: "Read",
        tool_input: { file_path: skillPath },
      }),
    ).toBeUndefined();
    const obsWrite = runBundledHook(bundleDir, "PreToolUse", {
      session_id: session,
      agent_id: "ag-obs-1",
      tool_use_id: "o2",
      tool_name: "Write",
      tool_input: { file_path: join(bundleDir, "workspace", "reports", "nope.md"), content: "x" },
    });
    expect((obsWrite?.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).toBe("deny");
    const obsBash = runBundledHook(bundleDir, "PreToolUse", {
      session_id: session,
      agent_id: "ag-obs-1",
      tool_use_id: "o3",
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    expect((obsBash?.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).toBe("deny");
  });

  test("reflex bundle build rejects a bundled subagent whose role is missing from profiles.json", async () => {
    const src = tempDir("bad-sub-src");
    const out = tempDir("bad-sub-out");
    createOrchestratorBlueprint(src, [{ file: "rogue.md", name: "rogue" }]);
    let caught: unknown;
    try {
      await buildAgentBundle({ source: src, outDir: out, distDir: DIST_DIR, force: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BundleError);
    expect((caught as BundleError).issues.some((i) => i.code === "UNKNOWN_SUBAGENT_ROLE")).toBe(true);
  });

  test("cross-host subagent role pinning enforces $ROOT write roots on Codex, Antigravity, Hermes, and OpenClaw", async () => {
    const src = tempDir("xhost-src");
    const bundleDir = tempDir("xhost-out");
    createOrchestratorBlueprint(src);
    await buildAgentBundle({
      source: src,
      outDir: bundleDir,
      distDir: DIST_DIR,
      hosts: ["claude-code", "codex", "antigravity", "hermes", "openclaw"],
      force: true,
    });
    const home = join(bundleDir, ".reflex-home");
    const agentSkill = join(bundleDir, ".agents", "skills", "review", "SKILL.md");
    const skillContent = readFileSync(agentSkill, "utf8");
    const allowedReport = join(bundleDir, "workspace", "reports", "ok.md");
    const forbiddenDraft = join(bundleDir, "workspace", "drafts", "bad.md");

    // 1. Codex: subagent pinned via agent_type="reviewer" overrides default kind="coordinator"
    const codexBad = await runHookInput(
      codexDialect,
      "PreToolUse",
      {
        session_id: "cx-1",
        cwd: bundleDir,
        agent_id: "sub-cx-1",
        agent_type: "reviewer",
        tool_use_id: "cx-c1",
        tool_name: "Write",
        tool_input: { file_path: forbiddenDraft, content: "nope" },
      },
      { home, kind: "coordinator" },
    );
    expect(codexBad.exitCode).toBe(2);

    // Advance reviewer's review-rail by reading SKILL.md, then confirm workspace/reports write is allowed for reviewer
    // while coordinator (without reviewer role pin) is denied on the same target.
    expect(
      (
        await runHookInput(
          codexDialect,
          "PreToolUse",
          {
            session_id: "cx-1",
            cwd: bundleDir,
            agent_id: "sub-cx-1",
            agent_type: "reviewer",
            tool_use_id: "cx-c2",
            tool_name: "Read",
            tool_input: { file_path: agentSkill },
          },
          { home, kind: "coordinator" },
        )
      ).exitCode,
    ).toBe(0);
    await runHookInput(
      codexDialect,
      "PostToolUse",
      {
        session_id: "cx-1",
        cwd: bundleDir,
        agent_id: "sub-cx-1",
        agent_type: "reviewer",
        tool_use_id: "cx-c2",
        tool_name: "Read",
        tool_input: { file_path: agentSkill },
        tool_response: { file: { content: skillContent } },
      },
      { home, kind: "coordinator" },
    );
    const codexReviewerReport = await runHookInput(
      codexDialect,
      "PreToolUse",
      {
        session_id: "cx-1",
        cwd: bundleDir,
        agent_id: "sub-cx-1",
        agent_type: "reviewer",
        tool_use_id: "cx-c3",
        tool_name: "Write",
        tool_input: { file_path: allowedReport, content: "ok" },
      },
      { home, kind: "coordinator" },
    );
    expect(codexReviewerReport.exitCode).toBe(0);
    expect(codexReviewerReport.stdout).toBeUndefined();

    const codexCoordReport = await runHookInput(
      codexDialect,
      "PreToolUse",
      {
        session_id: "cx-coord",
        cwd: bundleDir,
        tool_use_id: "cx-c4",
        tool_name: "Write",
        tool_input: { file_path: allowedReport, content: "nope" },
      },
      { home, kind: "coordinator" },
    );
    expect(codexCoordReport.exitCode).toBe(2);

    // 2. Antigravity: subagent pinned via agent.role="reviewer"
    const agBad = await runHookInput(
      antigravityDialect,
      "PreToolUse",
      {
        conversationId: "ag-1",
        workspacePaths: [bundleDir],
        agent: { kind: "sub", id: "sub-ag-1", role: "reviewer" },
        toolCall: { name: "write_file", args: { Path: forbiddenDraft, Content: "nope" }, id: "call-1" },
      },
      { home, kind: "coordinator" },
    );
    expect((agBad.stdout as { decision?: string } | undefined)?.decision).toBe("deny");

    const agReadPre = await runHookInput(
      antigravityDialect,
      "PreToolUse",
      {
        conversationId: "ag-1",
        workspacePaths: [bundleDir],
        agent: { kind: "sub", id: "sub-ag-1", role: "reviewer" },
        toolCall: { name: "read_file", args: { Path: agentSkill }, id: "call-read" },
      },
      { home, kind: "coordinator" },
    );
    expect((agReadPre.stdout as { decision?: string } | undefined)?.decision).not.toBe("deny");
    await runHookInput(
      antigravityDialect,
      "PostToolUse",
      {
        conversationId: "ag-1",
        workspacePaths: [bundleDir],
        agent: { kind: "sub", id: "sub-ag-1", role: "reviewer" },
        toolCall: { name: "read_file", args: { Path: agentSkill }, id: "call-read" },
        toolResult: { content: skillContent },
      },
      { home, kind: "coordinator" },
    );
    const agReviewerReport = await runHookInput(
      antigravityDialect,
      "PreToolUse",
      {
        conversationId: "ag-1",
        workspacePaths: [bundleDir],
        agent: { kind: "sub", id: "sub-ag-1", role: "reviewer" },
        toolCall: { name: "write_file", args: { Path: allowedReport, Content: "ok" }, id: "call-2" },
      },
      { home, kind: "coordinator" },
    );
    expect((agReviewerReport.stdout as { decision?: string } | undefined)?.decision).not.toBe("deny");

    const agCoordReport = await runHookInput(
      antigravityDialect,
      "PreToolUse",
      {
        conversationId: "ag-coord",
        workspacePaths: [bundleDir],
        toolCall: { name: "write_file", args: { Path: allowedReport, Content: "nope" }, id: "call-3" },
      },
      { home, kind: "coordinator" },
    );
    expect((agCoordReport.stdout as { decision?: string } | undefined)?.decision).toBe("deny");

    // 3. Hermes: subagent pinned via agent_role="reviewer"
    const hermesBad = await runHookInput(
      hermesDialect,
      "pre_tool_call",
      {
        session_id: "hm-1",
        cwd: bundleDir,
        agent_id: "sub-hm-1",
        agent_role: "reviewer",
        tool_name: "write_file",
        args: { path: forbiddenDraft, content: "nope" },
        tool_call_id: "hc-1",
      },
      { home, kind: "coordinator" },
    );
    expect((hermesBad.stdout as { action?: string } | undefined)?.action).toBe("block");

    const hermesReadPre = await runHookInput(
      hermesDialect,
      "pre_tool_call",
      {
        session_id: "hm-1",
        cwd: bundleDir,
        agent_id: "sub-hm-1",
        agent_role: "reviewer",
        tool_name: "read_file",
        args: { path: agentSkill },
        tool_call_id: "hc-read",
      },
      { home, kind: "coordinator" },
    );
    expect((hermesReadPre.stdout as { action?: string } | undefined)?.action).not.toBe("block");
    await runHookInput(
      hermesDialect,
      "post_tool_call",
      {
        session_id: "hm-1",
        cwd: bundleDir,
        agent_id: "sub-hm-1",
        agent_role: "reviewer",
        tool_name: "read_file",
        args: { path: agentSkill },
        result: skillContent,
        tool_call_id: "hc-read",
      },
      { home, kind: "coordinator" },
    );
    const hermesReviewerReport = await runHookInput(
      hermesDialect,
      "pre_tool_call",
      {
        session_id: "hm-1",
        cwd: bundleDir,
        agent_id: "sub-hm-1",
        agent_role: "reviewer",
        tool_name: "write_file",
        args: { path: allowedReport, content: "ok" },
        tool_call_id: "hc-2",
      },
      { home, kind: "coordinator" },
    );
    expect((hermesReviewerReport.stdout as { action?: string } | undefined)?.action).not.toBe("block");

    const hermesCoordReport = await runHookInput(
      hermesDialect,
      "pre_tool_call",
      {
        session_id: "hm-coord",
        cwd: bundleDir,
        tool_name: "write_file",
        args: { path: allowedReport, content: "nope" },
        tool_call_id: "hc-3",
      },
      { home, kind: "coordinator" },
    );
    expect((hermesCoordReport.stdout as { action?: string } | undefined)?.action).toBe("block");

    // 4. OpenClaw: subagent pinned via agentRole="observer" (write: none) blocks writes & exec, allows read
    const ocRead = await runHookInput(
      openclawDialect,
      "before_tool_call",
      {
        sessionKey: "oc-1",
        workspaceDir: bundleDir,
        isSubagent: true,
        agentId: "sub-oc-1",
        agentRole: "observer",
        toolName: "read",
        params: { path: allowedReport },
        toolCallId: "oc-c1",
      },
      { home, kind: "coordinator" },
    );
    expect(ocRead.stdout).toBeUndefined();

    const ocBadWrite = await runHookInput(
      openclawDialect,
      "before_tool_call",
      {
        sessionKey: "oc-1",
        workspaceDir: bundleDir,
        isSubagent: true,
        agentId: "sub-oc-1",
        agentRole: "observer",
        toolName: "write",
        params: { path: allowedReport, content: "nope" },
        toolCallId: "oc-c2",
      },
      { home, kind: "coordinator" },
    );
    expect((ocBadWrite.stdout as { block?: boolean } | undefined)?.block).toBe(true);
  });
});
