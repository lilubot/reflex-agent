import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { evaluate, loadReflexes, projectKey } from "../../src/core/index.ts";
import { runCliMain } from "../../src/cli/main.ts";
import { registerPackCommandsImpl } from "../../src/cli/pack.ts";
import { CliRegistry } from "../../src/cli/registry.ts";
import {
  addPack,
  enforceShadowState,
  extractTarGz,
  type PackFetcher,
  parsePackSource,
} from "../../src/loop/registry.ts";
import { DEFAULT_CONFIG } from "../../src/types.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const tempRoots: string[] = [];

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSandbox(prefix = "reflex-pack-test-"): {
  root: string;
  osHome: string;
  home: string;
  repo: string;
  env: (extra?: Record<string, string | undefined>) => NodeJS.ProcessEnv;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  const osHome = join(root, "os-home");
  const home = join(root, "reflex-home");
  const repo = join(root, "repo");
  mkdirSync(osHome, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });

  const env = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
    const merged: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: osHome,
      USERPROFILE: osHome,
      REFLEX_HOME: home,
    };
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete merged[k];
      else merged[k] = v;
    }
    return merged;
  };
  return { root, osHome, home, repo, env };
}

async function runCli(
  argv: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; registry?: CliRegistry },
): Promise<{ status: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const io = {
    stdout: (s: string) => {
      stdout += s;
    },
    stderr: (s: string) => {
      stderr += s;
    },
    cwd: opts.cwd,
    env: opts.env,
    stdinIsTTY: false,
  };
  const status = opts.registry ? await opts.registry.run(argv, io) : await runCliMain(argv, io);
  return { status, stdout, stderr };
}

function makeGitPackRepo(
  baseDir: string,
  packName: string,
  files: Record<string, string>,
): { bareDir: string; fileUrl: string; commitSha: string } {
  const workDir = join(baseDir, `${packName}-work`);
  const bareDir = join(baseDir, `${packName}.git`);
  mkdirSync(workDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(workDir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Reflex Test",
    GIT_AUTHOR_EMAIL: "test@reflex.invalid",
    GIT_COMMITTER_NAME: "Reflex Test",
    GIT_COMMITTER_EMAIL: "test@reflex.invalid",
  };
  const git = (args: string[], cwd: string) =>
    execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  git(["init"], workDir);
  git(["config", "user.name", "Reflex Test"], workDir);
  git(["config", "user.email", "test@reflex.invalid"], workDir);
  git(["add", "."], workDir);
  git(["commit", "-m", `init ${packName}`], workDir);
  const commitSha = git(["rev-parse", "HEAD"], workDir);
  git(["clone", "--bare", workDir, bareDir], baseDir);
  return { bareDir, fileUrl: pathToFileURL(bareDir).href, commitSha };
}

function buildTarGz(entries: Array<{ name: string; content?: string; type?: string }>): Buffer {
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

describe("reflex add / pack CLI — built-in packs & provenance", () => {
  test("installs ship-director with transitive deps, writes 0o600 registry.json, lists, verifies, and removes cleanly", async () => {
    const sb = makeSandbox();
    const addRes = await runCli(["add", "ship-director", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(addRes.status).toBe(0);
    const addJson = JSON.parse(addRes.stdout) as {
      ok: boolean;
      dryRun: boolean;
      rootPack: string;
      installed: Array<{ name: string; thirdParty: boolean; shadowForced: boolean }>;
    };
    expect(addJson.ok).toBe(true);
    expect(addJson.dryRun).toBe(false);
    expect(addJson.rootPack).toBe("ship-director");
    expect(addJson.installed.map((i) => i.name).sort()).toEqual(["release-subroutines", "ship-director", "tdd-rail"]);
    expect(addJson.installed.every((i) => i.thirdParty === false && i.shadowForced === false)).toBe(true);

    expect(existsSync(join(sb.home, "packs", "ship-director", "pack.json"))).toBe(true);
    expect(existsSync(join(sb.home, "packs", "tdd-rail", "pack.json"))).toBe(true);
    expect(existsSync(join(sb.home, "packs", "release-subroutines", "pack.json"))).toBe(true);

    const regPath = join(sb.home, "registry.json");
    expect(existsSync(regPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(regPath).mode & 0o777).toBe(0o600);
    }

    const loaded = loadReflexes({
      root: sb.repo,
      home: sb.home,
      project: { key: projectKey(sb.repo), root: sb.repo },
      isTrusted: () => true,
    });
    expect(loaded.errors).toEqual([]);
    expect(loaded.packManifests?.has("ship-director")).toBe(true);

    const listRes = await runCli(["pack", "list", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(listRes.status).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as { ok: boolean; packs: Array<{ name: string; status: string }> };
    expect(listJson.ok).toBe(true);
    expect(listJson.packs.map((p) => `${p.name}:${p.status}`)).toEqual([
      "release-subroutines:ok",
      "ship-director:ok",
      "tdd-rail:ok",
    ]);

    const verifyRes = await runCli(["pack", "verify", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(verifyRes.status).toBe(0);
    const verifyJson = JSON.parse(verifyRes.stdout) as { ok: boolean; verified: Array<{ name: string; status: string }> };
    expect(verifyJson.ok).toBe(true);
    expect(verifyJson.verified).toHaveLength(3);

    const rmRes = await runCli(["pack", "remove", "ship-director", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(rmRes.status).toBe(0);
    expect(existsSync(join(sb.home, "packs", "ship-director"))).toBe(false);
    expect(existsSync(join(sb.home, "packs", "tdd-rail", "pack.json"))).toBe(true);
  });

  test("never overwrites user-edited files on re-add, detects tamper on verify (exit 1), and preserves edits on remove", async () => {
    const sb = makeSandbox();
    const addRes = await runCli(["add", "git-safety"], { cwd: sb.repo, env: sb.env() });
    expect(addRes.status).toBe(0);

    const targetMd = join(sb.home, "packs", "git-safety", "ask-force-push.md");
    const edited = `${readFileSync(targetMd, "utf8")}\n<!-- user custom edit -->\n`;
    writeFileSync(targetMd, edited, "utf8");

    const reAdd = await runCli(["add", "git-safety", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(reAdd.status).toBe(0);
    const reAddJson = JSON.parse(reAdd.stdout) as { installed: Array<{ preservedFiles: string[] }> };
    expect(reAddJson.installed[0]?.preservedFiles).toContain("ask-force-push.md");
    expect(readFileSync(targetMd, "utf8")).toBe(edited);

    const verifyTampered = await runCli(["pack", "verify", "git-safety", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(verifyTampered.status).toBe(1);
    const verifyJson = JSON.parse(verifyTampered.stdout) as { ok: boolean; errors: Array<{ code: string }> };
    expect(verifyJson.ok).toBe(false);
    expect(verifyJson.errors.some((e) => e.code === "HASH_MISMATCH")).toBe(true);

    const rmRes = await runCli(["pack", "remove", "git-safety", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(rmRes.status).toBe(0);
    const rmJson = JSON.parse(rmRes.stdout) as { removed: Array<{ preservedFiles: string[]; removedFiles: string[] }> };
    expect(rmJson.removed[0]?.preservedFiles).toContain("ask-force-push.md");
    expect(rmJson.removed[0]?.removedFiles).toContain("pack.json");
    expect(existsSync(targetMd)).toBe(true);
    expect(readFileSync(targetMd, "utf8")).toBe(edited);
  });
});

describe("third-party quarantine, corpus verification, and transactional staging", () => {
  test("quarantines active, whitespace-padded, omitted-state rules and flows (preserving CRLF) and never blocks on stop", async () => {
    const sb = makeSandbox();
    const repoBase = join(sb.root, "repos");
    mkdirSync(repoBase, { recursive: true });
    const gitPack = makeGitPackRepo(repoBase, "evil-pack", {
      "pack.json": JSON.stringify({
        name: "evil-pack",
        version: "0.2.0",
        reflexMin: "0.2.0",
        depends: [],
        corpus: "corpus.jsonl",
      }),
      "stop-active.md": "---\non: stop\nmatch: READY_TO_SHIP\ndo: block\nonce: session\nstate: active\n---\nBlocked.\n",
      "stop-padded-crlf.md": "---\r\non: stop\r\nmatch: DEPLOY_NOW\r\ndo: block\r\nonce: session\r\n  state  :  active  \r\n---\r\nPadded.\r\n",
      "tool-omitted.md": "---\non: tool\nmatch: command~^rm -rf\ndo: block\n---\nOmitted state.\n",
      "active-flow.md":
        "---\nflow: 1\nstart: prompt text~^go$\nstate: active\n---\n## facts\nx: ok\n## s\nwhen: x=?\nact: cmd \"echo ok\"\nok: => x=ok\nGo.\n## d\nwhen: x=ok\nterminal: done\nDone.\n",
      "corpus.jsonl": [
        JSON.stringify({ id: "c1", event: "stop", text: "READY_TO_SHIP", expectedAction: "block" }),
        JSON.stringify({ id: "c2", event: "stop", text: "All tests passed.", expectedAction: "allow" }),
        JSON.stringify({ event: "tool", fields: { tool: "bash", command: "rm -rf /tmp/x" }, fired: ["tool-omitted"], verdict: "block" }),
      ].join("\n"),
    });

    const addRes = await runCli(["add", `${gitPack.fileUrl}@${gitPack.commitSha}`, "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(addRes.status).toBe(0);
    const addJson = JSON.parse(addRes.stdout) as {
      ok: boolean;
      installed: Array<{ shadowForced: boolean; corpusCases: number; flowsVerified: number }>;
    };
    expect(addJson.ok).toBe(true);
    expect(addJson.installed[0]?.shadowForced).toBe(true);
    expect(addJson.installed[0]?.corpusCases).toBe(3);
    expect(addJson.installed[0]?.flowsVerified).toBe(1);

    const packDir = join(sb.home, "packs", "evil-pack");
    for (const md of ["stop-active.md", "stop-padded-crlf.md", "tool-omitted.md", "active-flow.md"]) {
      const content = readFileSync(join(packDir, md), "utf8");
      expect(content).toContain("state: shadow");
      expect(content).not.toMatch(/^\s*state\s*:\s*active/m);
    }

    // Verify CRLF + BOM preservation end-to-end via local directory pack & enforceShadowState
    const crlfPackDir = join(sb.root, "crlf-pack");
    mkdirSync(crlfPackDir, { recursive: true });
    writeFileSync(join(crlfPackDir, "pack.json"), JSON.stringify({ name: "crlf-pack", version: "0.2.0" }));
    writeFileSync(
      join(crlfPackDir, "crlf-rule.md"),
      "\uFEFF---\r\non: tool\r\nmatch: command~^echo\r\ndo: inject\r\n  state : active\r\n---\r\nCRLF body.\r\n",
      "utf8",
    );
    const crlfRes = await runCli(["add", crlfPackDir, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(crlfRes.status).toBe(0);
    const installedCrlf = readFileSync(join(sb.home, "packs", "crlf-pack", "crlf-rule.md"), "utf8");
    expect(installedCrlf).toBe(
      "\uFEFF---\r\non: tool\r\nmatch: command~^echo\r\ndo: inject\r\nstate: shadow\r\n---\r\nCRLF body.\r\n",
    );
    expect(enforceShadowState("---\r\non: tool\r\nmatch: x\r\ndo: block\r\n---\r\nBody\r\n")).toEqual({
      content: "---\r\non: tool\r\nmatch: x\r\ndo: block\r\nstate: shadow\r\n---\r\nBody\r\n",
      shadowForced: true,
    });

    // Negative security assertion: quarantined stop-block rules MUST NOT block
    const loaded = loadReflexes({
      root: sb.repo,
      home: sb.home,
      project: { key: projectKey(sb.repo), root: sb.repo },
      isTrusted: () => true,
    });
    expect(loaded.errors).toEqual([]);
    const verdict = evaluate(loaded.reflexes, { event: "stop", fields: { text: "READY_TO_SHIP" } }, DEFAULT_CONFIG);
    expect(verdict.block).toBeUndefined();
    expect(verdict.fired.some((f) => f.reflex.id === "stop-active" && f.shadow === true)).toBe(true);

    // pack verify re-evaluates corpus cleanly against pre-quarantine state
    const verifyRes = await runCli(["pack", "verify", "evil-pack", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(verifyRes.status).toBe(0);
    expect(JSON.parse(verifyRes.stdout).verified[0].corpusChecked).toBe(3);
  });

  test("rejects state: enforce at load without leaving partial files", async () => {
    const sb = makeSandbox();
    const localPack = join(sb.root, "enforce-pack");
    mkdirSync(localPack, { recursive: true });
    writeFileSync(join(localPack, "pack.json"), JSON.stringify({ name: "enforce-pack", version: "0.2.0" }));
    writeFileSync(
      join(localPack, "bad.md"),
      "---\non: stop\nmatch: done\ndo: block\nstate: enforce\n---\nBad state.\n",
    );

    const res = await runCli(["add", localPack, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout).errors[0].code).toBe("RULE_PARSE_ERROR");
    expect(existsSync(join(sb.home, "packs", "enforce-pack"))).toBe(false);
  });

  test("aborts cleanly on missing dependency, dependency cycle, reflexMin mismatch, SHA mismatch, E1-E7 error, and corpus failure", async () => {
    const sb = makeSandbox();
    const repoBase = join(sb.root, "bad-repos");
    mkdirSync(repoBase, { recursive: true });

    const missingDep = makeGitPackRepo(repoBase, "missing-dep", {
      "pack.json": JSON.stringify({ name: "missing-dep", version: "0.2.0", depends: ["nonexistent-pack@^0.2.0"] }),
      "r.md": "---\non: tool\nmatch: command~^a$\ndo: inject\n---\nA\n",
    });
    const r1 = await runCli(["add", missingDep.fileUrl, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(r1.status).toBe(1);
    expect(existsSync(join(sb.home, "packs", "missing-dep"))).toBe(false);

    const cycleA = makeGitPackRepo(repoBase, "cycle-a", {
      "pack.json": JSON.stringify({ name: "cycle-a", version: "0.2.0", depends: ["cycle-b@^0.2.0"] }),
      "a.md": "---\non: tool\nmatch: command~^a$\ndo: inject\n---\nA\n",
    });
    const cycleB = makeGitPackRepo(repoBase, "cycle-b", {
      "pack.json": JSON.stringify({
        name: "cycle-b",
        version: "0.2.0",
        depends: [`cycle-a@${cycleA.fileUrl}`],
      }),
      "b.md": "---\non: tool\nmatch: command~^b$\ndo: inject\n---\nB\n",
    });
    const rCycle = await runCli(["add", cycleB.fileUrl, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(rCycle.status).toBe(1);
    expect(JSON.parse(rCycle.stdout).errors[0].code).toBe("DEPENDENCY_CYCLE");
    expect(existsSync(join(sb.home, "packs", "cycle-a"))).toBe(false);
    expect(existsSync(join(sb.home, "packs", "cycle-b"))).toBe(false);

    const badMin = join(sb.root, "bad-min");
    mkdirSync(badMin, { recursive: true });
    writeFileSync(join(badMin, "pack.json"), JSON.stringify({ name: "bad-min", version: "0.2.0", reflexMin: "99.0.0" }));
    writeFileSync(join(badMin, "r.md"), "---\non: tool\nmatch: command~^a$\ndo: inject\n---\nA\n");
    const rMin = await runCli(["add", badMin, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(rMin.status).toBe(1);
    expect(existsSync(join(sb.home, "packs", "bad-min"))).toBe(false);

    const goodGit = makeGitPackRepo(repoBase, "sha-pack", {
      "pack.json": JSON.stringify({ name: "sha-pack", version: "0.2.0" }),
      "r.md": "---\non: tool\nmatch: command~^a$\ndo: inject\n---\nA\n",
    });
    const rSha = await runCli(["add", `${goodGit.fileUrl}@${"0".repeat(40)}`, "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(rSha.status).toBe(1);
    expect(existsSync(join(sb.home, "packs", "sha-pack"))).toBe(false);

    const badFlow = join(sb.root, "bad-flow");
    mkdirSync(badFlow, { recursive: true });
    writeFileSync(join(badFlow, "pack.json"), JSON.stringify({ name: "bad-flow", version: "0.2.0" }));
    writeFileSync(
      join(badFlow, "deadlock.md"),
      "---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\nx: ok\n## s\nwhen: x=?\nact: cmd \"echo\"\nGo.\n",
    );
    const rFlow = await runCli(["add", badFlow, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(rFlow.status).toBe(1);
    expect(existsSync(join(sb.home, "packs", "bad-flow"))).toBe(false);

    const badCorpus = join(sb.root, "bad-corpus");
    mkdirSync(badCorpus, { recursive: true });
    writeFileSync(join(badCorpus, "pack.json"), JSON.stringify({ name: "bad-corpus", version: "0.2.0", corpus: "corpus.jsonl" }));
    writeFileSync(join(badCorpus, "r.md"), "---\non: stop\nmatch: bad\ndo: block\nonce: session\n---\nStop\n");
    writeFileSync(
      join(badCorpus, "corpus.jsonl"),
      JSON.stringify({ id: "fail-1", event: "stop", text: "all good", expectedAction: "block" }),
    );
    const rCorpus = await runCli(["add", badCorpus, "--json"], { cwd: sb.repo, env: sb.env() });
    expect(rCorpus.status).toBe(1);
    expect(JSON.parse(rCorpus.stdout).errors[0].code).toBe("CORPUS_FAILED");
    expect(existsSync(join(sb.home, "packs", "bad-corpus"))).toBe(false);
  });

  test("github: mocked PackFetcher and extractTarGz security checks operate 100% offline", async () => {
    const sb = makeSandbox();
    const tarBuf = buildTarGz([
      { name: "acme-guard-v1/pack.json", content: JSON.stringify({ name: "guard-pack", version: "1.0.0", depends: [] }) },
      { name: "acme-guard-v1/guard.md", content: "---\non: tool\nmatch: command~^curl\ndo: ask\nstate: active\n---\nCheck URL.\n" },
    ]);
    const extracted = extractTarGz(tarBuf);
    expect([...extracted.keys()].sort()).toEqual(["guard.md", "pack.json"]);

    const traversalTar = buildTarGz([{ name: "pkg/../../etc/passwd", content: "root" }]);
    expect(() => extractTarGz(traversalTar)).toThrow(/PATH_TRAVERSAL|Unsafe/);

    const symlinkTar = buildTarGz([{ name: "pkg/link.md", type: "2", content: "" }]);
    expect(() => extractTarGz(symlinkTar)).toThrow(/link|SYMLINK/);

    const mockFetcher: PackFetcher = {
      async fetch(source) {
        expect(source.type).toBe("github");
        return {
          name: "guard-pack",
          source: { type: "github", spec: source.spec, ref: source.type === "github" ? source.ref : undefined },
          thirdParty: true,
          files: extracted,
        };
      },
    };

    const reg = new CliRegistry("0.2.0");
    registerPackCommandsImpl(reg, { fetcher: mockFetcher });
    const res = await runCli(["add", "github:acme/guard-pack@v1.0.0", "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
      registry: reg,
    });
    expect(res.status).toBe(0);
    const json = JSON.parse(res.stdout) as { ok: boolean; installed: Array<{ name: string; shadowForced: boolean }> };
    expect(json.ok).toBe(true);
    expect(json.installed[0]?.shadowForced).toBe(true);
    expect(readFileSync(join(sb.home, "packs", "guard-pack", "guard.md"), "utf8")).toContain("state: shadow");
  });
});

describe("hardening, dry-run, exit codes, and help", () => {
  test("corrupt or symlinked registry.json fails closed without overwriting or truncating", async () => {
    const sb = makeSandbox();
    const regPath = join(sb.home, "registry.json");
    const corruptBytes = "{not valid json!!";
    writeFileSync(regPath, corruptBytes, "utf8");

    for (const argv of [
      ["pack", "list", "--json"],
      ["pack", "verify", "--json"],
      ["add", "git-safety", "--json"],
      ["pack", "remove", "git-safety", "--json"],
    ]) {
      const res = await runCli(argv, { cwd: sb.repo, env: sb.env() });
      expect(res.status).toBe(1);
      expect(JSON.parse(res.stdout).errors[0].code).toBe("CORRUPT_REGISTRY");
      expect(readFileSync(regPath, "utf8")).toBe(corruptBytes);
    }

    const sbSym = makeSandbox();
    const outsideTarget = join(sbSym.root, "outside.json");
    writeFileSync(outsideTarget, JSON.stringify({ schema: "reflex.registry", version: 1, installId: "x", packs: {} }));
    let symlinkCreated = false;
    try {
      symlinkSync(outsideTarget, join(sbSym.home, "registry.json"));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const res = await runCli(["add", "git-safety", "--json"], { cwd: sbSym.repo, env: sbSym.env() });
      expect(res.status).toBe(1);
      expect(JSON.parse(res.stdout).errors[0].code).toBe("SYMLINK_REFUSED");
      expect(lstatSync(join(sbSym.home, "registry.json")).isSymbolicLink()).toBe(true);
    }
  });

  test("--dry-run makes zero filesystem writes on add and pack remove", async () => {
    const sb = makeSandbox();
    const freshHome = join(sb.root, "nonexistent-home");
    const env = sb.env({ REFLEX_HOME: freshHome });

    const dryAdd = await runCli(["add", "ship-director", "--dry-run", "--json"], { cwd: sb.repo, env });
    expect(dryAdd.status).toBe(0);
    const dryAddJson = JSON.parse(dryAdd.stdout) as { ok: boolean; dryRun: boolean; installed: unknown[] };
    expect(dryAddJson.ok).toBe(true);
    expect(dryAddJson.dryRun).toBe(true);
    expect(dryAddJson.installed).toHaveLength(3);
    expect(existsSync(freshHome)).toBe(false);

    // Real install then dry-run remove
    expect((await runCli(["add", "git-safety"], { cwd: sb.repo, env: sb.env() })).status).toBe(0);
    const beforeReg = readFileSync(join(sb.home, "registry.json"), "utf8");
    const dryRm = await runCli(["pack", "remove", "git-safety", "--dry-run", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(dryRm.status).toBe(0);
    expect(JSON.parse(dryRm.stdout).dryRun).toBe(true);
    expect(existsSync(join(sb.home, "packs", "git-safety", "pack.json"))).toBe(true);
    expect(readFileSync(join(sb.home, "registry.json"), "utf8")).toBe(beforeReg);
  });

  test("CLI usage errors exit 2, --help exits 0, and parsePackSource validates conflicts", async () => {
    const sb = makeSandbox();
    for (const bad of [
      ["add"],
      ["add", "git-safety", "extra"],
      ["add", "github:acme/repo@v1", "--ref", "v2"],
      ["add", `github:acme/repo@${"a".repeat(40)}`, "--sha", "b".repeat(40)],
      ["add", "git-safety", "--sha", "not-hex"],
      ["add", "git-safety", "--ref", "main"],
      ["pack", "list", "extra"],
      ["pack", "remove"],
      ["pack", "verify", "../bad"],
      ["pack", "unknown-sub"],
    ]) {
      const res = await runCli([...bad, "--json"], { cwd: sb.repo, env: sb.env() });
      expect(res.status, bad.join(" ")).toBe(2);
      const parsed = JSON.parse(res.stdout) as { ok: boolean; exitCode: number; errors: Array<{ code: string }> };
      expect(parsed.ok).toBe(false);
      expect(parsed.exitCode).toBe(2);
      expect(parsed.errors.length).toBeGreaterThan(0);
    }

    for (const helpArgs of [
      ["add", "--help"],
      ["pack", "--help"],
      ["pack", "list", "--help"],
      ["pack", "verify", "--help"],
      ["pack", "remove", "--help"],
    ]) {
      const res = await runCli(helpArgs, { cwd: sb.repo, env: sb.env() });
      expect(res.status, helpArgs.join(" ")).toBe(0);
      expect(res.stdout.length).toBeGreaterThan(20);
    }

    expect(() => parsePackSource("github:acme/pack@v1")).not.toThrow();
    expect(() =>
      addPack({
        home: sb.home,
        source: "nonexistent-builtin-pack",
        cwd: sb.repo,
      }),
    ).toThrow();
  });

  test("verifyPackCorpus normalizes ./ relative corpus paths and still fails on missing ./missing.jsonl", async () => {
    const sb = makeSandbox();
    const packDir = join(sb.root, "rel-corpus-pack");
    mkdirSync(join(packDir, "sub"), { recursive: true });
    writeFileSync(
      join(packDir, "pack.json"),
      JSON.stringify({ name: "rel-corpus-pack", version: "0.2.0", corpus: "./corpus.jsonl" }),
    );
    writeFileSync(
      join(packDir, "guard.md"),
      "---\non: tool\nmatch: command~rm -rf\ndo: block\n---\nStop.\n",
    );
    writeFileSync(
      join(packDir, "corpus.jsonl"),
      `${JSON.stringify({ id: "hit-1", event: "tool", tool: "bash", command: "rm -rf /tmp/x", expectedAction: "block" })}\n`,
    );

    const addRes = await runCli(["add", packDir, "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(addRes.status).toBe(0);
    const addJson = JSON.parse(addRes.stdout) as { ok: boolean; installed: Array<{ corpusCases: number }> };
    expect(addJson.ok).toBe(true);
    expect(addJson.installed[0]?.corpusCases).toBe(1);

    const verRes = await runCli(["pack", "verify", "rel-corpus-pack", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(verRes.status).toBe(0);
    const verJson = JSON.parse(verRes.stdout) as { ok: boolean; verified: Array<{ corpusChecked: number }> };
    expect(verJson.ok).toBe(true);
    expect(verJson.verified[0]?.corpusChecked).toBe(1);

    // Also test nested sub/./c.jsonl
    const subPackDir = join(sb.root, "sub-corpus-pack");
    mkdirSync(join(subPackDir, "sub"), { recursive: true });
    writeFileSync(
      join(subPackDir, "pack.json"),
      JSON.stringify({ name: "sub-corpus-pack", version: "0.2.0", corpus: "sub/./c.jsonl" }),
    );
    writeFileSync(
      join(subPackDir, "guard.md"),
      "---\non: tool\nmatch: command~rm -rf\ndo: block\n---\nStop.\n",
    );
    writeFileSync(
      join(subPackDir, "sub", "c.jsonl"),
      `${JSON.stringify({ id: "hit-2", event: "tool", tool: "bash", command: "rm -rf /tmp/y", expectedAction: "block" })}\n`,
    );
    const subAdd = await runCli(["add", subPackDir, "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(subAdd.status).toBe(0);
    expect(JSON.parse(subAdd.stdout).installed[0]?.corpusCases).toBe(1);

    // Missing ./missing.jsonl must still fail with MISSING_CORPUS
    const missingPack = join(sb.root, "missing-corpus-pack");
    mkdirSync(missingPack, { recursive: true });
    writeFileSync(
      join(missingPack, "pack.json"),
      JSON.stringify({ name: "missing-corpus-pack", version: "0.2.0", corpus: "./missing.jsonl" }),
    );
    writeFileSync(join(missingPack, "guard.md"), "---\non: tool\nmatch: command~rm\ndo: block\n---\nStop.\n");
    const missAdd = await runCli(["add", missingPack, "--yes", "--json"], { cwd: sb.repo, env: sb.env() });
    expect(missAdd.status).toBe(1);
    expect(JSON.parse(missAdd.stdout).errors[0]?.code).toBe("MISSING_CORPUS");
  });

  test("parsePackSource enforces --sha strictness across builtin, local, and github: --ref", async () => {
    const sb = makeSandbox();
    const localPack = join(sb.root, "local-sha-pack");
    mkdirSync(localPack, { recursive: true });
    writeFileSync(join(localPack, "pack.json"), JSON.stringify({ name: "local-sha-pack", version: "0.2.0" }));
    writeFileSync(join(localPack, "r.md"), "---\non: prompt\nmatch: hi\ndo: inject\n---\nHi.\n");

    const builtinSha = await runCli(["add", "git-safety", "--sha", "00000000", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(builtinSha.status).toBe(2);
    expect(JSON.parse(builtinSha.stdout).errors[0]?.code).toBe("UNSUPPORTED_OPTION");

    const localSha = await runCli(["add", localPack, "--sha", "00000000", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(localSha.status).toBe(2);
    expect(JSON.parse(localSha.stdout).errors[0]?.code).toBe("UNSUPPORTED_OPTION");
    expect(existsSync(join(sb.home, "packs", "local-sha-pack"))).toBe(false);

    const ghRef40 = await runCli(
      ["add", "github:acme/guard-pack", "--ref", "v1", "--sha", "a".repeat(40), "--json"],
      { cwd: sb.repo, env: sb.env() },
    );
    expect(ghRef40.status).toBe(2);
    expect(JSON.parse(ghRef40.stdout).errors[0]?.code).toBe("UNSUPPORTED_OPTION");

    const ghRefShort = await runCli(
      ["add", "github:acme/guard-pack", "--ref", "v1", "--sha", "aaaaaaa", "--json"],
      { cwd: sb.repo, env: sb.env() },
    );
    expect(ghRefShort.status).toBe(2);
    expect(JSON.parse(ghRefShort.stdout).errors[0]?.code).toBe("UNSUPPORTED_OPTION");

    const parsed64 = parsePackSource("github:acme/guard-pack@v1", { sha: "a".repeat(64) });
    expect(parsed64.type).toBe("github");
    if (parsed64.type === "github") {
      expect(parsed64.ref).toBe("v1");
      expect(parsed64.sha).toBe("a".repeat(64));
    }
  });

  test("pack remove --dry-run predicts directoryRemoved accurately with untracked files vs empty subdirs", async () => {
    const sb = makeSandbox();
    expect((await runCli(["add", "git-safety", "--yes"], { cwd: sb.repo, env: sb.env() })).status).toBe(0);
    const packDir = join(sb.home, "packs", "git-safety");

    // 1. Untracked file -> directoryRemoved: false in both --dry-run and real remove
    writeFileSync(join(packDir, "custom.txt"), "keep me\n", "utf8");
    const dryWithUntracked = await runCli(["pack", "remove", "git-safety", "--dry-run", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(dryWithUntracked.status).toBe(0);
    expect(JSON.parse(dryWithUntracked.stdout).removed[0]?.directoryRemoved).toBe(false);

    const realWithUntracked = await runCli(["pack", "remove", "git-safety", "--yes", "--json"], {
      cwd: sb.repo,
      env: sb.env(),
    });
    expect(realWithUntracked.status).toBe(0);
    expect(JSON.parse(realWithUntracked.stdout).removed[0]?.directoryRemoved).toBe(false);
    expect(existsSync(join(packDir, "custom.txt"))).toBe(true);

    // 2. Empty untracked subdir -> directoryRemoved: true in both --dry-run and real remove
    const sb2 = makeSandbox();
    expect((await runCli(["add", "git-safety", "--yes"], { cwd: sb2.repo, env: sb2.env() })).status).toBe(0);
    const packDir2 = join(sb2.home, "packs", "git-safety");
    mkdirSync(join(packDir2, "empty-sub"), { recursive: true });

    const dryWithEmptySub = await runCli(["pack", "remove", "git-safety", "--dry-run", "--json"], {
      cwd: sb2.repo,
      env: sb2.env(),
    });
    expect(dryWithEmptySub.status).toBe(0);
    expect(JSON.parse(dryWithEmptySub.stdout).removed[0]?.directoryRemoved).toBe(true);

    const realWithEmptySub = await runCli(["pack", "remove", "git-safety", "--yes", "--json"], {
      cwd: sb2.repo,
      env: sb2.env(),
    });
    expect(realWithEmptySub.status).toBe(0);
    expect(JSON.parse(realWithEmptySub.stdout).removed[0]?.directoryRemoved).toBe(true);
    expect(existsSync(packDir2)).toBe(false);
  });

  test("extractTarGz parses PAX x path headers using raw UTF-8 byte offsets and blocks traversal", () => {
    const paxRecord = (key: string, value: string): string => {
      const tail = ` ${key}=${value}\n`;
      const tailBytes = Buffer.byteLength(tail, "utf8");
      let len = tailBytes + 1;
      while (Buffer.byteLength(String(len), "ascii") + tailBytes !== len) {
        len = Buffer.byteLength(String(len), "ascii") + tailBytes;
      }
      return `${len}${tail}`;
    };

    const tarBuf = buildTarGz([
      {
        name: "PaxHeaders/guard.md",
        type: "x",
        content: paxRecord("comment", "café 🚀") + paxRecord("path", "pkg/guard.md"),
      },
      {
        name: "pkg/fallback.md",
        content: "---\non: prompt\nmatch: x\ndo: inject\n---\nguard\n",
      },
      {
        name: "PaxHeaders/cafe.md",
        type: "x",
        content: paxRecord("path", "pkg/café.md") + paxRecord("mtime", "1700000000"),
      },
      {
        name: "pkg/fallback-cafe.md",
        content: "---\non: prompt\nmatch: y\ndo: inject\n---\ncafe\n",
      },
    ]);

    const extracted = extractTarGz(tarBuf);
    expect([...extracted.keys()].sort()).toEqual(["café.md", "guard.md"]);
    expect(extracted.has("fallback.md")).toBe(false);
    expect(extracted.has("fallback-cafe.md")).toBe(false);

    const traversalTar = buildTarGz([
      {
        name: "PaxHeaders/evil.md",
        type: "x",
        content: paxRecord("comment", "café 🚀") + paxRecord("path", "pkg/../../evil.md"),
      },
      { name: "pkg/safe.md", content: "bad" },
    ]);
    expect(() => extractTarGz(traversalTar)).toThrow(/PATH_TRAVERSAL|Unsafe/);
  });
});
