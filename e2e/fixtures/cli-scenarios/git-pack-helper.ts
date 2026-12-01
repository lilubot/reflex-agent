import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runProcess } from "../../lib/process.ts";
import type { E2ESandboxInterface } from "../../lib/types.ts";

export interface LocalGitPackRepo {
  packName: string;
  workDir: string;
  bareDir: string;
  fileUrl: string;
  commitSha: string;
}

/**
 * Materializes a static pack fixture or inline file map into an isolated
 * git working tree + bare git repo inside `sb.root` (never checking `.git`
 * into `e2e/fixtures/` and never hitting the network).
 */
export async function createLocalGitPackRepo(
  sb: E2ESandboxInterface,
  packName: string,
  sourceOrFiles: string | Record<string, string>,
): Promise<LocalGitPackRepo> {
  const reposBase = join(sb.root, "git-packs");
  const workDir = join(reposBase, `${packName}-work`);
  const bareDir = join(reposBase, `${packName}.git`);
  mkdirSync(workDir, { recursive: true });
  mkdirSync(reposBase, { recursive: true });

  if (typeof sourceOrFiles === "string") {
    cpSync(sourceOrFiles, workDir, { recursive: true });
  } else {
    for (const [relPath, content] of Object.entries(sourceOrFiles)) {
      const target = join(workDir, relPath);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
  }

  const gitEnv = sb.env({
    GIT_AUTHOR_NAME: "Reflex E2E",
    GIT_AUTHOR_EMAIL: "e2e@reflex.invalid",
    GIT_COMMITTER_NAME: "Reflex E2E",
    GIT_COMMITTER_EMAIL: "e2e@reflex.invalid",
  });

  const runGit = async (args: readonly string[], cwd: string): Promise<string> => {
    const res = await runProcess("git", args, { cwd, env: gitEnv });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
    }
    return res.stdout.trim();
  };

  await runGit(["init"], workDir);
  await runGit(["config", "user.name", "Reflex E2E"], workDir);
  await runGit(["config", "user.email", "e2e@reflex.invalid"], workDir);
  await runGit(["add", "."], workDir);
  await runGit(["commit", "-m", `feat: initial ${packName}`], workDir);
  const commitSha = await runGit(["rev-parse", "HEAD"], workDir);
  await runGit(["clone", "--bare", workDir, bareDir], reposBase);

  return {
    packName,
    workDir,
    bareDir,
    fileUrl: pathToFileURL(bareDir).href,
    commitSha,
  };
}
