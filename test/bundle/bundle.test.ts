import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import {
  buildAgentBundle,
  BundleError,
  inspectAgentBundle,
  parseAgentBundleManifest,
  parseBundleLock,
  verifyAgentBundle,
} from "../../src/bundle/index.ts";
import { buildReflexHooks, isReflexHookCommand, uninstallClaudeSettings } from "../../src/claude-code/settings.ts";
import { runCliMain } from "../../src/cli/main.ts";
import { parseStrictJSON } from "../../src/core/json.ts";
import { parseProfiles } from "../../src/core/profile.ts";
import { skipWithoutBuild } from "../built-artifact.ts";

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

describe.skipIf(skipWithoutBuild())("reflex bundle build / verify / inspect", () => {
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

type JsonSchemaNode = Record<string, unknown>;

function validateAgentSchema(schema: JsonSchemaNode, value: unknown, root: JsonSchemaNode): boolean {
  if (typeof schema.$ref === "string") {
    const m = /^#\/\$defs\/([A-Za-z0-9_-]+)$/.exec(schema.$ref);
    if (!m) return false;
    const defs = root.$defs as Record<string, JsonSchemaNode> | undefined;
    if (!defs || !Object.hasOwn(defs, m[1]!)) return false;
    if (!validateAgentSchema(defs[m[1]!]!, value, root)) return false;
  }
  if (schema.type !== undefined) {
    const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    if (schema.type !== actual) return false;
  }
  if (Object.hasOwn(schema, "const") && JSON.stringify(value) !== JSON.stringify(schema.const)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) return false;
  if (typeof value === "string") {
    const len = [...value].length;
    if (typeof schema.minLength === "number" && len < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && len > schema.maxLength) return false;
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) return false;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (schema.uniqueItems === true) {
      const seen = new Set(value.map((v) => JSON.stringify(v)));
      if (seen.size !== value.length) return false;
    }
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      for (const item of value) {
        if (!validateAgentSchema(schema.items as JsonSchemaNode, item, root)) return false;
      }
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required as string[]) {
        if (!Object.hasOwn(obj, req)) return false;
      }
    }
    const props = schema.properties as Record<string, JsonSchemaNode> | undefined;
    for (const key of Object.keys(obj)) {
      if (props && Object.hasOwn(props, key)) {
        if (!validateAgentSchema(props[key]!, obj[key], root)) return false;
      } else if (schema.additionalProperties === false) {
        return false;
      }
    }
  }
  return true;
}

describe("agent.json schema alignment, non-string errors, and lock key portability", () => {
  const schema = parseStrictJSON(readFileSync(join(REPO_ROOT, "schemas", "agent-bundle.schema.json"), "utf8")) as JsonSchemaNode;

  test("agent-bundle.schema.json matches parseAgentBundleManifest for static constraints and duplicate hosts", () => {
    const validCases = [
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "ok-agent", displayName: "OK Agent" }),
      JSON.stringify({
        schema: "reflex.agent",
        version: 1,
        name: "full-agent",
        displayName: "Full Agent",
        description: "Valid description",
        reflexMin: "0.2.0-alpha.1+build.4",
        defaultKind: "lead",
        hosts: ["claude-code", "codex"],
        persona: "persona/SOUL.md",
        profiles: "profiles.json",
        config: "config.json",
        mcp: ".mcp.json",
        packs: ["packs/core"],
        skills: [{ id: "review", path: "skills/review/SKILL.md", compile: true, state: "shadow" }],
        agents: ["agents/reviewer.md"],
        tools: ["tools/check.mjs"],
        workspaceDirs: ["workspace/reports"],
        seedFiles: [{ from: "seeds/example.md", to: "workspace/reports/example.md" }],
      }),
      JSON.stringify({
        schema: "reflex.agent",
        version: 1,
        name: "dot-names",
        displayName: "Dot Names",
        hosts: ["codex"],
        persona: "a..b/.../file.md",
      }),
    ];

    for (const raw of validCases) {
      const doc = parseStrictJSON(raw);
      expect(validateAgentSchema(schema, doc, schema), raw).toBe(true);
      expect("message" in parseAgentBundleManifest(raw, "agent.json"), raw).toBe(false);
    }

    const invalidCases = [
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "   " }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "bad\u0007name" }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", description: "bad\u0007desc" }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", reflexMin: "not-a-version" }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", reflexMin: "01.2.0" }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", hosts: ["codex", "codex"] }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", persona: "./SOUL.md" }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", packs: ["packs/./core"] }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", skills: [{ id: "r", path: "./SKILL.md" }] }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", agents: ["agents/"] }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", tools: ["C:\\tool.mjs"] }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", workspaceDirs: ["workspace/../x"] }),
      JSON.stringify({
        schema: "reflex.agent",
        version: 1,
        name: "a",
        displayName: "A",
        seedFiles: [{ from: "./a.md", to: "workspace/a.md" }],
      }),
      JSON.stringify({
        schema: "reflex.agent",
        version: 1,
        name: "a",
        displayName: "A",
        seedFiles: [{ from: "seeds/a.md", to: "./a.md" }],
      }),
    ];

    for (const raw of invalidCases) {
      const doc = parseStrictJSON(raw);
      expect(validateAgentSchema(schema, doc, schema), raw).toBe(false);
      expect("message" in parseAgentBundleManifest(raw, "agent.json"), raw).toBe(true);
    }
  });

  test("parseAgentBundleManifest returns ReflexError instead of throwing on null-prototype object field values", () => {
    const objectFieldCases = [
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", defaultKind: {} }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", hosts: [{}] }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", packs: [{}] }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", skills: [{ id: {}, path: "skills/a.md" }] }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", seedFiles: [{ from: {}, to: "workspace/a.md" }] }),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", seedFiles: [{ from: "seeds/a.md", to: {} }] }),
    ];
    for (const raw of objectFieldCases) {
      const res = parseAgentBundleManifest(raw, "agent.json");
      expect("message" in res, raw).toBe(true);
    }
  });

  test("parseBundleLock requires canonical forward-slash file keys and rejects backslashes", () => {
    const base = {
      schema: "reflex.bundle.lock",
      version: 1,
      name: "demo",
      displayName: "Demo",
      description: "",
      reflexVersion: "0.3.0",
      hosts: ["codex"],
      packs: [],
      skills: [],
      agents: [],
      tools: [],
    };
    const sha = "a".repeat(64);
    const ok = parseBundleLock(JSON.stringify({ ...base, files: { "tools/check.mjs": sha } }), "bundle-manifest.json");
    expect("message" in ok).toBe(false);

    const bad = parseBundleLock(JSON.stringify({ ...base, files: { "tools\\check.mjs": sha } }), "bundle-manifest.json");
    expect("message" in bad).toBe(true);
  });
});

describe("bundle CLI option and help validation", () => {
  test("rejects empty --host \"\" with INVALID_OPTION and does not advertise persona in bundle inspect help", async () => {
    const src = tempDir("cli-empty-host-src");
    const out = tempDir("cli-empty-host-out");
    createGenericBlueprint(src);

    const outBuf: string[] = [];
    const errBuf: string[] = [];
    const io = {
      stdout: (s: string) => outBuf.push(s),
      stderr: (s: string) => errBuf.push(s),
      cwd: REPO_ROOT,
      env: process.env,
      stdinIsTTY: false,
    };

    const code = await runCliMain(["bundle", "build", src, "--out", out, "--host", "", "--dry-run", "--json"], io);
    expect(code).toBe(2);
    const errPayload = JSON.parse(outBuf.join(""));
    expect(errPayload.ok).toBe(false);
    expect(errPayload.errors[0].code).toBe("INVALID_OPTION");

    outBuf.length = 0;
    errBuf.length = 0;
    const helpCode = await runCliMain(["bundle", "inspect", "--help"], io);
    expect(helpCode).toBe(0);
    expect(outBuf.join("").toLowerCase()).not.toContain("persona");

    // Verify invalid manifest object value surfaces INVALID_MANIFEST (not BUNDLE_ERROR) via CLI.
    const badSrc = tempDir("cli-bad-manifest");
    writeFileSync(
      join(badSrc, "agent.json"),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "a", displayName: "A", defaultKind: {} }),
      "utf8",
    );
    outBuf.length = 0;
    const badCode = await runCliMain(["bundle", "build", badSrc, "--out", tempDir("cli-bad-out"), "--dry-run", "--json"], io);
    expect(badCode).toBe(1);
    const badPayload = JSON.parse(outBuf.join(""));
    expect(badPayload.errors[0].code).toBe("INVALID_MANIFEST");
  });
});

describe.skipIf(skipWithoutBuild())("bundle security, collision, staging, rebuild, and verification hardening", () => {
  const expectBundleCode = async (fn: () => Promise<unknown>, code: string): Promise<BundleError> => {
    let caught: unknown;
    try {
      await fn();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BundleError);
    expect((caught as BundleError).issues.some((i) => i.code === code)).toBe(true);
    return caught as BundleError;
  };

  test("rejects seed collisions with generated files and workspace dirs while allowing nested seeds", async () => {
    const src = tempDir("seed-collide-src");
    createGenericBlueprint(src);
    mkdirSync(join(src, "seeds"), { recursive: true });
    writeFileSync(join(src, "seeds", "doc.md"), "# Seed\n", "utf8");
    const manifestPath = join(src, "agent.json");
    const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;

    // Collides with AGENTS.md
    writeFileSync(manifestPath, JSON.stringify({ ...baseManifest, seedFiles: [{ from: "seeds/doc.md", to: "AGENTS.md" }] }, null, 2));
    await expectBundleCode(
      () => buildAgentBundle({ source: src, outDir: tempDir("seed-agents-dry"), distDir: DIST_DIR, dryRun: true }),
      "SEED_DESTINATION_COLLISION",
    );
    await expectBundleCode(
      () => buildAgentBundle({ source: src, outDir: tempDir("seed-agents-real"), distDir: DIST_DIR }),
      "SEED_DESTINATION_COLLISION",
    );

    // Collides with workspaceDirs (equal and ancestor)
    for (const badTarget of ["workspace/reports", "workspace"]) {
      writeFileSync(manifestPath, JSON.stringify({ ...baseManifest, seedFiles: [{ from: "seeds/doc.md", to: badTarget }] }, null, 2));
      await expectBundleCode(
        () => buildAgentBundle({ source: src, outDir: tempDir("seed-ws-dry"), distDir: DIST_DIR, dryRun: true }),
        "SEED_WORKSPACE_COLLISION",
      );
      await expectBundleCode(
        () => buildAgentBundle({ source: src, outDir: tempDir("seed-ws-real"), distDir: DIST_DIR }),
        "SEED_WORKSPACE_COLLISION",
      );
    }

    // Valid seed nested beneath workspace/reports succeeds
    const okOut = tempDir("seed-ok-out");
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...baseManifest, seedFiles: [{ from: "seeds/doc.md", to: "workspace/reports/example.md" }] }, null, 2),
    );
    const built = await buildAgentBundle({ source: src, outDir: okOut, distDir: DIST_DIR });
    expect(built.filesWritten).toContain("workspace/reports/example.md");
    expect(readFileSync(join(okOut, "workspace", "reports", "example.md"), "utf8")).toBe("# Seed\n");
  });

  test("rejects destination collisions for declared tools and agents", async () => {
    const src = tempDir("dup-dest-src");
    createGenericBlueprint(src);
    mkdirSync(join(src, "a"), { recursive: true });
    mkdirSync(join(src, "b"), { recursive: true });
    writeFileSync(join(src, "a", "check.mjs"), "console.log('a');\n", "utf8");
    writeFileSync(join(src, "b", "check.mjs"), "console.log('b');\n", "utf8");
    writeFileSync(join(src, "a", "reviewer.md"), "---\nname: reviewer\n---\nA\n", "utf8");
    writeFileSync(join(src, "b", "reviewer.md"), "---\nname: reviewer\n---\nB\n", "utf8");

    const manifestPath = join(src, "agent.json");
    const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;

    writeFileSync(manifestPath, JSON.stringify({ ...baseManifest, tools: ["a/check.mjs", "b/check.mjs"] }, null, 2));
    await expectBundleCode(
      () => buildAgentBundle({ source: src, outDir: tempDir("dup-tool-out"), distDir: DIST_DIR, dryRun: true }),
      "DUPLICATE_TOOL_DESTINATION",
    );

    writeFileSync(
      manifestPath,
      JSON.stringify({ ...baseManifest, tools: ["tools/helper.mjs"], agents: ["a/reviewer.md", "b/reviewer.md"] }, null, 2),
    );
    await expectBundleCode(
      () => buildAgentBundle({ source: src, outDir: tempDir("dup-agent-out"), distDir: DIST_DIR, dryRun: true }),
      "DUPLICATE_AGENT_DESTINATION",
    );
  });

  test("rejects symlinked source asset parents, symlinks inside packs during dry-run, and --out inside a source pack", async () => {
    const outside = tempDir("outside");
    writeFileSync(join(outside, "secret.md"), "top secret\n", "utf8");

    // 1. Symlinked source parent directory
    const symParentSrc = tempDir("sym-parent-src");
    createGenericBlueprint(symParentSrc);
    rmSync(join(symParentSrc, "persona"), { recursive: true, force: true });
    symlinkSync(outside, join(symParentSrc, "persona"), "dir");
    const symManifestPath = join(symParentSrc, "agent.json");
    const symManifest = JSON.parse(readFileSync(symManifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(symManifestPath, JSON.stringify({ ...symManifest, persona: "persona/secret.md" }, null, 2));
    await expectBundleCode(
      () => buildAgentBundle({ source: symParentSrc, outDir: tempDir("sym-parent-out"), distDir: DIST_DIR, dryRun: true }),
      "SYMLINK_REFUSED",
    );

    // 2. Symlink inside pack directory caught during dry-run
    const symPackSrc = tempDir("sym-pack-src");
    createGenericBlueprint(symPackSrc);
    symlinkSync(join(outside, "secret.md"), join(symPackSrc, "packs", "core", "link.md"));
    await expectBundleCode(
      () => buildAgentBundle({ source: symPackSrc, outDir: tempDir("sym-pack-out"), distDir: DIST_DIR, dryRun: true }),
      "SYMLINK_REFUSED",
    );

    // 3. --out inside source pack rejected before creating anything; beside source pack succeeds
    const overlapSrc = tempDir("overlap-src");
    createGenericBlueprint(overlapSrc);
    const nestedOut = join(overlapSrc, "packs", "core", "nested-out");
    await expectBundleCode(
      () => buildAgentBundle({ source: overlapSrc, outDir: nestedOut, distDir: DIST_DIR }),
      "OUTPUT_INSIDE_SOURCE",
    );
    expect(existsSync(nestedOut)).toBe(false);

    const siblingOut = join(overlapSrc, "packs", "core-out");
    const ok = await buildAgentBundle({ source: overlapSrc, outDir: siblingOut, distDir: DIST_DIR });
    expect(ok.outDir).toBe(siblingOut);
  });

  test("rejects non-regular direct manifest path without blocking (POSIX FIFO)", async () => {
    if (process.platform === "win32") return;
    const dir = tempDir("fifo-manifest");
    const fifoPath = join(dir, "agent.json");
    execFileSync("mkfifo", [fifoPath]);
    await expectBundleCode(
      () => buildAgentBundle({ source: fifoPath, outDir: tempDir("fifo-out"), distDir: DIST_DIR, dryRun: true }),
      "INVALID_SOURCE_FILE",
    );
  });

  test("rejects pre-existing symlinked output directories before writing outside outDir", async () => {
    const src = tempDir("sym-out-src");
    createGenericBlueprint(src);
    const out = tempDir("sym-out-dest");
    const outside = tempDir("sym-out-outside");
    symlinkSync(outside, join(out, ".claude"), "dir");

    await expectBundleCode(
      () => buildAgentBundle({ source: src, outDir: out, distDir: DIST_DIR, force: true }),
      "SYMLINK_REFUSED",
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  test("preserves empty target and previous valid bundle when validation fails", async () => {
    const src = tempDir("rollback-src");
    createGenericBlueprint(src);
    mkdirSync(join(src, "agents"), { recursive: true });
    writeFileSync(join(src, "agents", "rogue.md"), "---\nname: rogue\n---\nUnknown role.\n", "utf8");
    const manifestPath = join(src, "agent.json");
    const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...baseManifest, agents: ["agents/rogue.md"] }, null, 2));

    // 1. Empty target stays empty so fixing role allows retry without --force
    const emptyOut = tempDir("rollback-empty-out");
    await expectBundleCode(
      () => buildAgentBundle({ source: src, outDir: emptyOut, distDir: DIST_DIR }),
      "UNKNOWN_SUBAGENT_ROLE",
    );
    expect(readdirSync(emptyOut)).toEqual([]);

    // Fix role and build without --force
    writeFileSync(join(src, "agents", "rogue.md"), "---\nname: reviewer\n---\nValid role.\n", "utf8");
    const firstValid = await buildAgentBundle({ source: src, outDir: emptyOut, distDir: DIST_DIR });
    expect(verifyAgentBundle(emptyOut).ok).toBe(true);
    const lockBefore = readFileSync(join(emptyOut, ".reflex-home", "bundle-manifest.json"), "utf8");

    // 2. Forced rebuild with failing replacement leaves previous valid bundle intact
    writeFileSync(join(src, "agents", "rogue.md"), "---\nname: nonexistent\n---\nBroken role.\n", "utf8");
    await expectBundleCode(
      () => buildAgentBundle({ source: src, outDir: emptyOut, distDir: DIST_DIR, force: true }),
      "UNKNOWN_SUBAGENT_ROLE",
    );
    expect(verifyAgentBundle(emptyOut).ok).toBe(true);
    expect(readFileSync(join(emptyOut, ".reflex-home", "bundle-manifest.json"), "utf8")).toBe(lockBefore);
    expect(firstValid.filesWritten.length).toBeGreaterThan(0);
  });

  test("removes obsolete host files on forced rebuild, preserves unrelated files, and refuses unowned packs dir", async () => {
    const src = tempDir("rebuild-src");
    createGenericBlueprint(src);
    const out = tempDir("rebuild-out");

    // Initial Claude Code build + unrelated file
    const claudeBuilt = await buildAgentBundle({ source: src, outDir: out, distDir: DIST_DIR, hosts: ["claude-code"] });
    const lockObj = JSON.parse(readFileSync(join(out, ".reflex-home", "bundle-manifest.json"), "utf8")) as {
      files: Record<string, string>;
    };
    expect(claudeBuilt.filesWritten).toEqual([...Object.keys(lockObj.files), ".reflex-home/bundle-manifest.json"].sort());
    expect(readFileSync(join(out, "AGENTS.md"), "utf8")).toContain(".claude/skills/review/SKILL.md");
    expect(readFileSync(join(out, "AGENTS.md"), "utf8")).not.toContain(".agents/skills/review/SKILL.md");

    writeFileSync(join(out, "notes.txt"), "user notes\n", "utf8");
    mkdirSync(join(out, ".reflex-home", "packs", "manual-pack"), { recursive: true });
    writeFileSync(join(out, ".reflex-home", "packs", "manual-pack", "README.txt"), "keep me\n", "utf8");

    // Rebuild for Codex only with --force
    await buildAgentBundle({ source: src, outDir: out, distDir: DIST_DIR, hosts: ["codex"], force: true });
    expect(verifyAgentBundle(out).ok).toBe(true);
    expect(existsSync(join(out, ".codex", "hooks.json"))).toBe(true);
    expect(existsSync(join(out, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(join(out, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(out, ".claude", "skills", "review", "SKILL.md"))).toBe(false);
    expect(existsSync(join(out, ".reflex-home", "runtime", "reflex-cc.js"))).toBe(false);
    expect(readFileSync(join(out, "notes.txt"), "utf8")).toBe("user notes\n");
    expect(readFileSync(join(out, ".reflex-home", "packs", "manual-pack", "README.txt"), "utf8")).toBe("keep me\n");
    expect(readFileSync(join(out, "AGENTS.md"), "utf8")).toContain(".agents/skills/review/SKILL.md");
    expect(readFileSync(join(out, "AGENTS.md"), "utf8")).not.toContain(".claude/skills/review/SKILL.md");

    // Multi-host guide lists both paths
    const multiOut = tempDir("multi-guide-out");
    await buildAgentBundle({ source: src, outDir: multiOut, distDir: DIST_DIR, hosts: ["claude-code", "codex"] });
    const multiGuide = readFileSync(join(multiOut, "AGENTS.md"), "utf8");
    expect(multiGuide).toContain(".claude/skills/review/SKILL.md");
    expect(multiGuide).toContain(".agents/skills/review/SKILL.md");

    // Unowned .reflex-home/packs without a bundle lock is refused even with --force
    const unownedOut = tempDir("unowned-packs-out");
    const manualPackFile = join(unownedOut, ".reflex-home", "packs", "custom", "rule.md");
    mkdirSync(join(unownedOut, ".reflex-home", "packs", "custom"), { recursive: true });
    writeFileSync(manualPackFile, "manual pack\n", "utf8");
    await expectBundleCode(
      () => buildAgentBundle({ source: src, outDir: unownedOut, distDir: DIST_DIR, force: true }),
      "UNOWNED_PACKS_DIR",
    );
    expect(readFileSync(manualPackFile, "utf8")).toBe("manual pack\n");
  });

  test("verifyAgentBundle enforces parent containment, host completeness independent of lock, and read error reporting", async () => {
    const src = tempDir("verify-hard-src");
    createGenericBlueprint(src);
    const out = tempDir("verify-hard-out");
    await buildAgentBundle({ source: src, outDir: out, distDir: DIST_DIR, hosts: ["codex"] });
    expect(verifyAgentBundle(out).ok).toBe(true);

    // 1. Symlinked parent directory pointing outside bundle with matching bytes is rejected
    const outsideTools = tempDir("outside-tools");
    writeFileSync(join(outsideTools, "helper.mjs"), readFileSync(join(out, "tools", "helper.mjs")));
    rmSync(join(out, "tools"), { recursive: true, force: true });
    symlinkSync(outsideTools, join(out, "tools"), "dir");
    const symVerified = verifyAgentBundle(out);
    expect(symVerified.ok).toBe(false);
    expect(symVerified.issues.some((i) => i.code === "SYMLINK_REFUSED")).toBe(true);

    // Restore regular tools directory
    rmSync(join(out, "tools"), { force: true });
    mkdirSync(join(out, "tools"), { recursive: true });
    writeFileSync(join(out, "tools", "helper.mjs"), readFileSync(join(outsideTools, "helper.mjs")));
    expect(verifyAgentBundle(out).ok).toBe(true);

    // 2. Missing Codex config + missing lock entry fails independently of lock.files
    const lockPath = join(out, ".reflex-home", "bundle-manifest.json");
    const lockBefore = readFileSync(lockPath, "utf8");
    const editedLock = JSON.parse(lockBefore) as { files: Record<string, string> };
    delete editedLock.files[".codex/hooks.json"];
    delete editedLock.files[".reflex-home/runtime/reflex-hook.js"];
    writeFileSync(lockPath, `${JSON.stringify(editedLock, null, 2)}\n`, "utf8");
    rmSync(join(out, ".codex", "hooks.json"), { force: true });
    const missingHostRes = verifyAgentBundle(out);
    expect(missingHostRes.ok).toBe(false);
    expect(missingHostRes.issues.some((i) => i.code === "UNLOCKED_HOST_FILE" && i.file?.endsWith("hooks.json"))).toBe(true);
    expect(missingHostRes.issues.some((i) => i.code === "MISSING_HOST_CONFIG")).toBe(true);
    expect(missingHostRes.issues.some((i) => i.code === "UNLOCKED_HOST_FILE" && i.file?.endsWith("reflex-hook.js"))).toBe(true);

    // 3. Unreadable regular file reports BUNDLE_FILE_READ_ERROR (distinct from HASH_MISMATCH) and continues checking
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const readOut = tempDir("verify-read-err");
      await buildAgentBundle({ source: src, outDir: readOut, distDir: DIST_DIR, hosts: ["codex"] });
      const target = join(readOut, "tools", "helper.mjs");
      const other = join(readOut, "AGENTS.md");
      writeFileSync(other, `${readFileSync(other, "utf8")}\ntampered\n`, "utf8");
      chmodSync(target, 0o000);
      try {
        const res = verifyAgentBundle(readOut);
        expect(res.ok).toBe(false);
        expect(res.issues.some((i) => i.code === "BUNDLE_FILE_READ_ERROR" && i.file === target)).toBe(true);
        expect(res.issues.some((i) => i.code === "HASH_MISMATCH" && i.file === other)).toBe(true);
      } finally {
        chmodSync(target, 0o644);
      }
    }
  });

  test("inspectAgentBundle fails on corrupted profiles.json while allowing valid profile-free bundles", async () => {
    const src = tempDir("inspect-err-src");
    const out = tempDir("inspect-err-out");
    createGenericBlueprint(src);
    await buildAgentBundle({ source: src, outDir: out, distDir: DIST_DIR });

    // Corrupt profiles.json -> inspect must fail instead of returning roles: []
    writeFileSync(join(out, ".reflex-home", "profiles.json"), "{broken json", "utf8");
    let caught: unknown;
    try {
      inspectAgentBundle(out);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BundleError);
    expect((caught as BundleError).issues.some((i) => i.code === "REFLEX_LOAD_ERROR")).toBe(true);

    // Valid profile-free bundle returns empty roles with no errors
    const pfSrc = tempDir("inspect-pf-src");
    const pfOut = tempDir("inspect-pf-out");
    writeFileSync(
      join(pfSrc, "agent.json"),
      JSON.stringify({ schema: "reflex.agent", version: 1, name: "no-profiles", displayName: "No Profiles" }),
      "utf8",
    );
    await buildAgentBundle({ source: pfSrc, outDir: pfOut, distDir: DIST_DIR });
    const inspected = inspectAgentBundle(pfOut);
    expect(inspected.roles).toEqual([]);
  });
});
