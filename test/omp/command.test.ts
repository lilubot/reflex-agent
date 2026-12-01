// /reflex command characterization (issue #93 seam 2): pins the dispatch surface the
// move to src/omp/command.ts must preserve. Drives the registered handler exactly as
// the host would; passes identically before and after the move.

import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectKey } from "../../src/core/index.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import reflex from "../../src/omp/index.ts";
import { makePi } from "./fake-host.ts";

let home: string;
let repo: string;
let oldEnv: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "reflex-home-"));
  repo = mkdtempSync(join(tmpdir(), "reflex-repo-"));
  mkdirSync(join(repo, ".reflex"), { recursive: true });
  oldEnv = process.env.REFLEX_HOME;
  process.env.REFLEX_HOME = home;
});

afterEach(() => {
  if (oldEnv === undefined) delete process.env.REFLEX_HOME;
  else process.env.REFLEX_HOME = oldEnv;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

const HELP = "reflex: /reflex [status] | report | check [flow] | learn | review | distill [harness] | global | trust | pause | resume";

describe("/reflex command", () => {
  test("help and ? print the usage line", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.command()!.handler("help", fake.ctx);
    await fake.command()!.handler("?", fake.ctx);
    expect(fake.notifies).toEqual([HELP, HELP]);
  });

  test("session-scoped input before session_start reports the gate, unknown input included", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.command()!.handler("", fake.ctx); // empty args = status (gated)
    await fake.command()!.handler("review", fake.ctx);
    await fake.command()!.handler("nonsense", fake.ctx); // unknown falls through to gated status
    expect(fake.notifies).toEqual([
      "reflex: no session yet",
      "reflex: no session yet",
      "reflex: no session yet",
    ]);
  });

  test("ungated subcommands answer before session_start", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.command()!.handler("trust", fake.ctx);
    await fake.command()!.handler("check", fake.ctx);
    await fake.command()!.handler("check void", fake.ctx);
    await fake.command()!.handler("pause", fake.ctx);
    expect(fake.notifies).toEqual([
      "reflex: nothing untrusted",
      "reflex check: no flows",
      "reflex check: no flow named void",
      "reflex paused (logging continues)",
    ]);
  });

  test("status (default and unknown input) reports the empty project", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    fake.notifies.length = 0;
    await fake.command()!.handler("", fake.ctx);
    await fake.command()!.handler("nonsense", fake.ctx);
    const expected = [
      `reflex project ${projectKey(repo)}`,
      "  0 loaded (0 active, 0 shadow)",
    ].join("\n");
    expect(fake.notifies[0]!.startsWith(expected)).toBe(true);
    expect(fake.notifies[1]!.startsWith(expected)).toBe(true); // unknown input = status
    expect(fake.notifies[0]).toBe(fake.notifies[1]);
    expect(fake.notifies[0]!.endsWith("0 pending proposal(s) — /reflex review")).toBe(true);
  });

  test("pause and resume report and show in status", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.command()!.handler("pause", fake.ctx);
    await fake.command()!.handler("resume", fake.ctx);
    await fake.emit("session_start", {});
    fake.notifies.length = 0;
    await fake.command()!.handler("pause", fake.ctx);
    await fake.command()!.handler("", fake.ctx);
    expect(fake.notifies[0]).toBe("reflex paused (logging continues)");
    expect(fake.notifies[1]!.startsWith(`reflex project ${projectKey(repo)} (paused)`)).toBe(true);
    fake.notifies.length = 0;
    await fake.command()!.handler("resume", fake.ctx);
    await fake.command()!.handler("", fake.ctx);
    expect(fake.notifies[0]).toBe("reflex resumed");
    expect(fake.notifies[1]!.startsWith(`reflex project ${projectKey(repo)}\n`)).toBe(true);
  });

  test("global with no beaten holdouts says so", async () => {
    const fake = makePi(repo);
    reflex(fake.pi);
    await fake.emit("session_start", {});
    fake.notifies.length = 0;
    await fake.command()!.handler("global", fake.ctx);
    expect(fake.notifies).toEqual(["reflex global: no rule has beaten its holdout in 2+ projects"]);
  });

  test("review applies nothing against the pre-switch root when the session switches mid-selection", async () => {
    const other = mkdtempSync(join(tmpdir(), "reflex-other-"));
    mkdirSync(join(other, ".reflex"), { recursive: true });
    try {
      const dead = join(repo, ".reflex", "dead.md");
      writeFileSync(dead, "---\non: tool\nmatch: command~^npm\ndo: inject\n---\nuse pnpm\n");
      const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
      utimesSync(dead, old, old); // never fired and long idle → prune-delete proposal
      const fake = makePi(repo);
      reflex(fake.pi);
      await fake.emit("session_start", {});
      await fake.command()!.handler("trust", fake.ctx); // untrusted rules never reach review
      fake.notifies.length = 0;
      // a session switch rebinds the host's project/log mid-await exactly as index.ts does (#96)
      fake.ctx.ui.select = async (_t, options) => {
        await fake.emit("session_switch", {}, { ...fake.ctx, cwd: other });
        return options[0];
      };
      await fake.command()!.handler("review", fake.ctx);
      expect(existsSync(dead)).toBe(true); // the pre-switch project's file is not touched
      expect(fake.notifies.some((n) => n.includes("skipped delete"))).toBe(true);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
