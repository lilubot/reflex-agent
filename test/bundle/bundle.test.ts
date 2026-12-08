import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { buildAgentBundle, inspectAgentBundle, parseAgentBundleManifest, verifyAgentBundle } from "../../src/bundle/index.ts";
import { buildReflexHooks, isReflexHookCommand, uninstallClaudeSettings } from "../../src/claude-code/settings.ts";
import { runCliMain } from "../../src/cli/main.ts";
import { parseProfiles } from "../../src/core/profile.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const DIST_DIR = join(REPO_ROOT, "dist");

const temps: string[] = [];
const tempDir = (tag: string): string => {
  const d = mkdtempSync(join(tmpdir(), `reflex-bundle-${tag}-`));
  temps.push(d);
  return d;
};

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function createGenericBlueprint(dir: string): void {
  mkdirSync(join(dir, "persona"), { recursive: true });
  mkdirSync(join(dir, "skills", "review"), { recursive: true });
  mkdirSync(join(dir, "packs", "core"), { recursive: true });
  mkdirSync(join(dir, "packs", "review"), { recursive: true });
  mkdirSync(join(dir, "tools"), { recursive: true });

  writeFileSync(join(dir, "persona", "SOUL.md"), "# Generic Specialist Agent\n\nFollow the bundled packs and skills.\n", "utf8");
  writeFileSync(
    join(dir, "profiles.json"),
    JSON.stringify(
      {
        kinds: {
          lead: { write: ["$ROOT/workspace/reports", "$ROOT/workspace/drafts"], packs: ["core", "review"] },
          reviewer: { write: ["$ROOT/workspace/reports"], packs: ["core", "review"] },
          observer: { write: "none", packs: ["core"] },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(dir, "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: Standard review checklist.\n---\n# Review Skill\n\nVerify artifacts before writing reports.\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "packs", "core", "pack.json"),
    JSON.stringify({ name: "core", version: "1.0.0", description: "Core safety rules.", reflexMin: "0.2.0", depends: [] }, null, 2),
    "utf8",
  );
  writeFileSync(
    join(dir, "packs", "core", "block-protected.md"),
    "---\non: tool\nmatch: tool~^(?:write|edit)$,path_glob:**/protected/**\ndo: block\n---\nProtected directory is immutable.\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "packs", "core", "block-outside.md"),
    "---\non: tool\nmatch: outside~(?:^|\\n)(?:edit|write|ast_edit|bash)\\s\ndo: block\n---\nTarget falls outside role write roots.\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "packs", "review", "pack.json"),
    JSON.stringify(
      {
        name: "review",
        version: "1.0.0",
        description: "Review workflow pack.",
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
    join(dir, "packs", "review", "review-flow.md"),
    [
      "---",
      "flow: 1",
      "start: prompt text~\\bstart\\s+review\\b",
      "---",
      "## facts",
      "skill_read: yes",
      "written: yes",
      "",
      "## done",
      "when: written=yes",
      "terminal: done",
      "Review completed.",
      "",
      "## load-skill",
      "when: skill_read=?",
      "act: tool~^read$,path_glob:**/skills/review/SKILL.md",
      "ok: => skill_read=yes",
      "Read .claude/skills/review/SKILL.md first.",
      "",
      "## write-report",
      "when: skill_read=yes, written=?",
      "act: tool~^(?:write|edit)$,path_glob:**/workspace/reports/**",
      "ok: => written=yes",
      "Write the review report under workspace/reports/.",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(dir, "tools", "helper.mjs"), 'console.log("ok");\n', "utf8");
  writeFileSync(
    join(dir, "agent.json"),
    JSON.stringify(
      {
        schema: "reflex.agent",
        version: 1,
        name: "generic-agent",
        displayName: "Generic Specialist Agent",
        description: "Self-contained generic test agent bundle.",
        reflexMin: "0.2.0",
        defaultKind: "lead",
        hosts: ["claude-code"],
        persona: "persona/SOUL.md",
        profiles: "profiles.json",
        skills: [{ id: "review", path: "skills/review/SKILL.md" }],
        packs: ["packs/core", "packs/review"],
        tools: ["tools/helper.mjs"],
        workspaceDirs: ["workspace/reports", "workspace/drafts"],
      },
      null,
      2,
    ),
    "utf8",
  );
}

describe("$ROOT portable write roots in profiles.json", () => {
  test("expands $ROOT and $ROOT/<subpath> on POSIX and Win32 and rejects traversal or missing root", () => {
    const raw = JSON.stringify({
      kinds: {
        lead: { write: ["$ROOT/workspace/drafts", "$ROOT/workspace/reports/"] },
        all: { write: ["$ROOT"] },
      },
    });
    const okPosix = parseProfiles(raw, "profiles.json", "/home/alice", posix, "/opt/agents/demo");
    expect("message" in okPosix).toBe(false);
    if ("message" in okPosix) throw new Error(okPosix.message);
    expect(okPosix.kinds.lead?.write?.roots).toEqual([
      "/opt/agents/demo/workspace/drafts",
      "/opt/agents/demo/workspace/reports",
    ]);
    expect(okPosix.kinds.all?.write?.roots).toEqual(["/opt/agents/demo"]);

    const okWin = parseProfiles(
      JSON.stringify({ kinds: { lead: { write: ["$ROOT\\workspace\\drafts"] } } }),
      "profiles.json",
      "C:\\Users\\Alice",
      win32,
      "D:\\Agents\\Demo",
    );
    expect("message" in okWin).toBe(false);
    if ("message" in okWin) throw new Error(okWin.message);
    expect(okWin.kinds.lead?.write?.roots).toEqual(["d:/agents/demo/workspace/drafts"]);

    expect("message" in parseProfiles(raw, "profiles.json", "/home/alice", posix)).toBe(true);
    expect(
      "message" in
        parseProfiles(
          JSON.stringify({ kinds: { lead: { write: ["$ROOT/../secret"] } } }),
          "profiles.json",
          "/home/alice",
          posix,
          "/opt/agents/demo",
        ),
    ).toBe(true);
    expect(
      "message" in
        parseProfiles(
          JSON.stringify({ kinds: { lead: { write: ["workspace/drafts"] } } }),
          "profiles.json",
          "/home/alice",
          posix,
          "/opt/agents/demo",
        ),
    ).toBe(true);
  });
});

describe("Claude Code settings recognition of portable --home / --kind flags", () => {
  test("buildReflexHooks emits portable commands recognized by isReflexHookCommand and cleanly uninstalled", () => {
    const hooks = buildReflexHooks(".reflex-home/runtime/reflex-cc.js", {
      homeFlag: ".reflex-home",
      kindFlag: "lead",
    });
    const cmd = hooks.PreToolUse![0]!.hooks[0]!.command;
    expect(cmd).toBe("node '.reflex-home/runtime/reflex-cc.js' --home '.reflex-home' --kind 'lead' hook PreToolUse");
    expect(isReflexHookCommand(cmd)).toBe(true);

    const dir = tempDir("cc-uninstall");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, `${JSON.stringify({ hooks }, null, 2)}\n`, "utf8");
    const removed = uninstallClaudeSettings({ settingsPath });
    expect(removed.ok).toBe(true);
    expect(removed.changed).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({});
  });
});

describe("agent.json manifest validation", () => {
  test("rejects invalid schemas, duplicate keys, unknown keys, traversal paths, and unsupported hosts", () => {
    const bads = [
      "{bad",
      JSON.stringify({ schema: "other", version: 1, name: "a", displayName: "A" }),
      JSON.stringify({ schema: "reflex.agent", version: 2, name: "a", displayName: "A" }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", unknownKey: true }),
      '{"schema":"reflex.agent","version":1,"name":"a","name":"b","displayName":"A"}',
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", persona: "../outside.md" }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", hosts: ["unknown-host"] }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", reflexMin: "99.0.0" }),
    ];
    for (const raw of bads) {
      const res = parseAgentBundleManifest(raw, "agent.json");
      expect("message" in res).toBe(true);
    }
  });
});

describe("reflex bundle build / verify / inspect", () => {
  test("builds multi-host bundle, verifies checksums, and detects tampering", async () => {
    const src = tempDir("src");
    const out = tempDir("multi-host");
    createGenericBlueprint(src);

    const built = await buildAgentBundle({
      source: src,
      outDir: out,
      distDir: DIST_DIR,
      hosts: ["claude-code", "codex", "antigravity", "hermes", "openclaw"],
      force: true,
    });
    expect(built.name).toBe("generic-agent");
    expect(built.hosts).toEqual(["claude-code", "codex", "antigravity", "hermes", "openclaw"]);
    expect(built.rulesCount).toBe(2);
    expect(built.flowsCount).toBe(1);
    expect(existsSync(join(out, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(out, "CLAUDE.md"))).toBe(true);
    expect(existsSync(join(out, ".claude", "skills", "review", "SKILL.md"))).toBe(true);
    expect(existsSync(join(out, ".agents", "skills", "review", "SKILL.md"))).toBe(true);
    expect(existsSync(join(out, ".claude", "settings.json"))).toBe(true);
    expect(existsSync(join(out, ".codex", "hooks.json"))).toBe(true);
    expect(existsSync(join(out, ".agents", "plugins", "reflex", "hooks.json"))).toBe(true);
    expect(existsSync(join(out, ".hermes", "plugins", "reflex", "__init__.py"))).toBe(true);
    expect(existsSync(join(out, ".openclaw", "extensions", "reflex", "index.js"))).toBe(true);
    expect(existsSync(join(out, ".openclaw", "extensions", "reflex", "openclaw.plugin.json"))).toBe(true);
    expect(existsSync(join(out, ".reflex-home", "runtime", "reflex-cc.js"))).toBe(true);
    expect(existsSync(join(out, ".reflex-home", "runtime", "reflex-hook.js"))).toBe(true);
    expect(existsSync(join(out, ".reflex-home", "runtime", "reflex-openclaw.js"))).toBe(true);

    const verified = verifyAgentBundle(out);
    expect(verified.ok).toBe(true);
    expect(verified.issues).toEqual([]);

    const inspected = inspectAgentBundle(out);
    expect(inspected.roles.map((r) => r.kind)).toEqual(["lead", "observer", "reviewer"]);
    expect(inspected.packs.length).toBe(2);
    expect(inspected.skills).toEqual(["review"]);

    const ruleFile = join(out, ".reflex-home", "packs", "core", "block-protected.md");
    writeFileSync(ruleFile, `${readFileSync(ruleFile, "utf8")}\n<!-- tampered -->\n`, "utf8");
    const tampered = verifyAgentBundle(out);
    expect(tampered.ok).toBe(false);
    expect(tampered.issues.some((i) => i.code === "HASH_MISMATCH")).toBe(true);
  });

  test("supports compile: true skills (thin pointer + compiled pack) and CLI JSON output", async () => {
    const bp = tempDir("compile-bp");
    const out = tempDir("compile-out");
    mkdirSync(join(bp, "skills", "deploy-check"), { recursive: true });
    writeFileSync(
      join(bp, "skills", "deploy-check", "SKILL.md"),
      [
        "---",
        "name: deploy-check",
        "description: Check release readiness before deploying.",
        "---",
        "# Deploy Check",
        "",
        "<!-- reflex:profile posture=advisory -->",
        "Always confirm change ticket IDs and rollback steps before releasing to production.",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(bp, "agent.json"),
      JSON.stringify(
        {
          schema: "reflex.agent",
          version: 1,
          name: "compiled-skill-agent",
          displayName: "Compiled Skill Agent",
          skills: [{ id: "deploy-check", path: "skills/deploy-check/SKILL.md", compile: true, state: "active" }],
        },
        null,
        2,
      ),
      "utf8",
    );

    const outBuf: string[] = [];
    const errBuf: string[] = [];
    const io = {
      stdout: (s: string) => outBuf.push(s),
      stderr: (s: string) => errBuf.push(s),
      cwd: REPO_ROOT,
      env: process.env,
      stdinIsTTY: false,
    };
    const code = await runCliMain(["bundle", "build", bp, "--out", out, "--force", "--json"], io);
    expect(code).toBe(0);
    const payload = JSON.parse(outBuf.join(""));
    expect(payload.ok).toBe(true);
    expect(payload.packs).toContain("skill-deploy-check");
    const pointer = readFileSync(join(out, ".claude", "skills", "deploy-check", "SKILL.md"), "utf8");
    expect(pointer).toContain("<!-- reflex: compiled");

    outBuf.length = 0;
    const vCode = await runCliMain(["bundle", "verify", out, "--json"], io);
    expect(vCode).toBe(0);
    expect(JSON.parse(outBuf.join("")).ok).toBe(true);

    outBuf.length = 0;
    const iCode = await runCliMain(["bundle", "inspect", out, "--json"], io);
    expect(iCode).toBe(0);
    expect(JSON.parse(outBuf.join("")).name).toBe("compiled-skill-agent");
  });
});
