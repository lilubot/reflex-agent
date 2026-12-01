import { describe, expect, test } from "bun:test";
import { matchCmd, parseCmdMatcher, parseShellSegments, segmentMatchesCmd } from "../../src/core/cmd-match.ts";

describe("cmd-match", () => {
  test("parses valid cmd matchers with pipe token alternation", () => {
    const m = parseCmdMatcher('cmd "gh pr create|merge|ready"');
    expect(typeof m).toBe("object");
    if (typeof m === "string") throw new Error(m);
    expect(m.kind).toBe("cmd");
    expect(m.tokens).toEqual([["gh"], ["pr"], ["create", "merge", "ready"]]);
  });

  test("rejects empty, unclosed, non-quoted, control chars, empty alternation, and >300 chars", () => {
    expect(typeof parseCmdMatcher("cmd")).toBe("string");
    expect(typeof parseCmdMatcher("cmd git push")).toBe("string");
    expect(typeof parseCmdMatcher('cmd ""')).toBe("string");
    expect(typeof parseCmdMatcher('cmd "   "')).toBe("string");
    expect(typeof parseCmdMatcher('cmd "git push')).toBe("string");
    expect(typeof parseCmdMatcher('cmd "git push" extra')).toBe("string");
    expect(typeof parseCmdMatcher('cmd "git| push"')).toBe("string");
    expect(typeof parseCmdMatcher('cmd "git\npush"')).toBe("string");
    expect(typeof parseCmdMatcher(`cmd "${"a".repeat(301)}"`)).toBe("string");
    expect(typeof parseCmdMatcher(`cmd "${"a".repeat(300)}"`)).toBe("object");
  });

  test("handles quotes, comments, redirections, and chains", () => {
    const m = parseCmdMatcher('cmd "git push"');
    if (typeof m === "string") throw new Error(m);

    expect(matchCmd(m, 'echo "git push --force"')).toBe(false);
    expect(matchCmd(m, "printf 'git push'")).toBe(false);
    expect(matchCmd(m, "git status # git push")).toBe(false);
    expect(matchCmd(m, "git commit -m 'fix git push'")).toBe(false);
    expect(matchCmd(m, "echo ok >/tmp/out && git push origin main 2>&1")).toBe(true);
    expect(matchCmd(m, "true || git push origin main")).toBe(true);
    expect(matchCmd(m, "git status; git push")).toBe(true);
    expect(matchCmd(m, "git status\ngit push")).toBe(true);
    expect(matchCmd(m, "git status | cat")).toBe(false);
  });

  test("unwraps env, cd, sudo, nohup, command, rtk, and subshells", () => {
    const m = parseCmdMatcher('cmd "git push"');
    if (typeof m === "string") throw new Error(m);

    expect(matchCmd(m, 'FOO=1 BAR="a b" cd repo && git push origin feat')).toBe(true);
    expect(matchCmd(m, "env -u HOME CI=1 git push")).toBe(true);
    expect(matchCmd(m, "sudo -u root -- git push")).toBe(true);
    expect(matchCmd(m, "nohup time builtin command -- git push")).toBe(true);
    expect(matchCmd(m, "command -v git push")).toBe(false);
    expect(matchCmd(m, "rtk bypass git push")).toBe(true);
    expect(matchCmd(m, "rtk git push")).toBe(true);
    expect(matchCmd(m, 'bash -c "git push origin main"')).toBe(true);
    expect(matchCmd(m, "echo $(git push origin main)")).toBe(true);
    expect(matchCmd(m, "echo `git push`")).toBe(true);
    expect(matchCmd(m, "(cd sub && git push)")).toBe(true);
  });

  test("skips git global flags when matching git subcommands", () => {
    const m = parseCmdMatcher('cmd "git push"');
    if (typeof m === "string") throw new Error(m);

    expect(matchCmd(m, "git -C /tmp/repo push origin main")).toBe(true);
    expect(matchCmd(m, "git -c user.name=x --no-pager push")).toBe(true);
    expect(matchCmd(m, "git --git-dir=/tmp/g --work-tree=/tmp/w push")).toBe(true);
    expect(matchCmd(m, "git -Crepo push")).toBe(true);
    expect(matchCmd(m, "git pull origin main")).toBe(false);
  });

  test("supports Windows and POSIX executable paths and extensions", () => {
    const bare = parseCmdMatcher('cmd "git push"');
    const exeOnly = parseCmdMatcher('cmd "git.exe push"');
    if (typeof bare === "string" || typeof exeOnly === "string") throw new Error("unexpected");

    expect(matchCmd(bare, "C:\\Git\\bin\\git.exe push origin main")).toBe(true);
    expect(matchCmd(bare, '"C:\\Program Files\\Git\\bin\\git.exe" push origin main')).toBe(true);
    expect(matchCmd(bare, "/usr/local/bin/GIT push")).toBe(true);
    expect(matchCmd(exeOnly, "C:\\Git\\bin\\git.exe push")).toBe(true);
    expect(matchCmd(exeOnly, "git push")).toBe(false);
  });

  test("handles short-flag bundling, --flag=val, and stops option parsing at --", () => {
    const dryRun = parseCmdMatcher('cmd "git push --dry-run"');
    const force = parseCmdMatcher('cmd "rm -rf"');
    if (typeof dryRun === "string" || typeof force === "string") throw new Error("unexpected");

    expect(matchCmd(dryRun, "git push --dry-run origin main")).toBe(true);
    expect(matchCmd(dryRun, "git push --dry-run=yes origin main")).toBe(true);
    expect(matchCmd(dryRun, "git push -- --dry-run")).toBe(false);
    expect(matchCmd(force, "rm -rf /tmp/x")).toBe(true);
    expect(matchCmd(force, "rm -f -r /tmp/x")).toBe(true);
    expect(matchCmd(force, "rm -r /tmp/x")).toBe(false);
  });

  test("fails closed on unclosed quotes and bounds input at INPUT_CAP (20,000)", () => {
    const m = parseCmdMatcher('cmd "git push"');
    if (typeof m === "string") throw new Error(m);

    expect(parseShellSegments('git push "unclosed').malformed).toBe(true);
    expect(matchCmd(m, 'git push "unclosed')).toBe(false);
    expect(matchCmd(m, "git push 'unclosed")).toBe(false);
    expect(matchCmd(m, undefined)).toBe(false);

    const padded = "echo " + "a".repeat(20_050) + " && git push";
    expect(matchCmd(m, padded)).toBe(false);
  });

  test("segmentMatchesCmd evaluates per-segment independently for safe composition", () => {
    const push = parseCmdMatcher('cmd "git push"');
    const dry = parseCmdMatcher('cmd "git push --dry-run"');
    if (typeof push === "string" || typeof dry === "string") throw new Error("unexpected");

    const parsed = parseShellSegments("git push --dry-run && git push origin main");
    expect(parsed.malformed).toBe(false);
    expect(parsed.segments.some((s) => segmentMatchesCmd(s, push) && !segmentMatchesCmd(s, dry))).toBe(true);
  });

  test("handles quoted argv flags/env values, no-space redirects, env -S, bash options, -- positional, and trailing unclosed quotes", () => {
    const force = parseCmdMatcher('cmd "git push --force"');
    const forceOr = parseCmdMatcher('cmd "git push --force|-f"');
    const push = parseCmdMatcher('cmd "git push"');
    const checkoutDash = parseCmdMatcher('cmd "git checkout -- main"');
    if (typeof force === "string" || typeof forceOr === "string" || typeof push === "string" || typeof checkoutDash === "string") {
      throw new Error("unexpected");
    }

    expect(matchCmd(force, 'FOO="bar" git push --force')).toBe(true);
    expect(matchCmd(force, 'env FOO="1 2" git push --force')).toBe(true);
    expect(matchCmd(force, 'git "--no-pager" push --force')).toBe(true);
    expect(matchCmd(force, 'git push "--force"')).toBe(true);
    expect(matchCmd(force, "git push '--force'")).toBe(true);
    expect(matchCmd(force, 'git push --for"ce"')).toBe(true);
    expect(matchCmd(forceOr, 'git push "--force" origin main')).toBe(true);
    expect(matchCmd(force, '"FOO=bar" git push --force')).toBe(false);

    expect(matchCmd(push, "git push>/dev/null")).toBe(true);
    expect(matchCmd(push, "git push</tmp/in")).toBe(true);
    expect(matchCmd(push, "git push&>/dev/null")).toBe(true);

    expect(matchCmd(force, 'env -S "git push --force"')).toBe(true);
    expect(matchCmd(force, 'env --split-string="git push --force"')).toBe(true);
    expect(matchCmd(force, 'bash -c -- "git push --force"')).toBe(true);
    expect(matchCmd(force, 'bash -o errexit -c "git push --force"')).toBe(true);
    expect(matchCmd(force, 'sh +o errexit -c "git push --force"')).toBe(true);

    expect(matchCmd(checkoutDash, "git checkout -- main")).toBe(true);
    expect(matchCmd(checkoutDash, "git checkout main")).toBe(false);

    expect(matchCmd(push, 'git push --force ; echo "unclosed')).toBe(true);
    expect(parseShellSegments('git push --force ; echo "unclosed').malformed).toBe(true);
    expect(parseShellSegments('git push --force ; echo "unclosed').segments).toHaveLength(1);
  });

  test("strips env -S option flags, skips >&/dev/null target, and handles sudo quoted env assignments", () => {
    const force = parseCmdMatcher('cmd "git push --force"');
    const origin = parseCmdMatcher('cmd "git push origin"');
    const gitOnly = parseCmdMatcher('cmd "git"');
    if (typeof force === "string" || typeof origin === "string" || typeof gitOnly === "string") {
      throw new Error("unexpected");
    }

    expect(matchCmd(force, 'env -S "-u FOO git push --force"')).toBe(true);
    expect(matchCmd(force, 'env -S "-u FOO" git push --force')).toBe(true);
    expect(matchCmd(force, 'env -S "--unset=FOO" git push --force')).toBe(true);
    expect(matchCmd(force, 'sudo "FOO=1" git push --force')).toBe(true);
    expect(matchCmd(gitOnly, 'sudo "git" push')).toBe(true);
    expect(matchCmd(origin, "git push >&/dev/null origin")).toBe(true);
    expect(matchCmd(origin, "git push 2>&1 origin")).toBe(true);
    expect(matchCmd(origin, "git push >&- origin")).toBe(true);
  });

  test("handles bundled env short options (-iS, -0S, -ivS, -iu, -uS) and spaced >& redirects", () => {
    const force = parseCmdMatcher('cmd "git push --force"');
    const push = parseCmdMatcher('cmd "git push"');
    const origin = parseCmdMatcher('cmd "git push origin"');
    const echo = parseCmdMatcher('cmd "echo"');
    if (typeof force === "string" || typeof push === "string" || typeof origin === "string" || typeof echo === "string") {
      throw new Error("unexpected");
    }

    expect(matchCmd(force, 'env -iS "git push --force"')).toBe(true);
    expect(matchCmd(force, 'env -0S "git push --force"')).toBe(true);
    expect(matchCmd(force, 'env -ivS "git push --force"')).toBe(true);
    expect(matchCmd(force, "env -iu FOO git push --force")).toBe(true);
    expect(matchCmd(force, 'env -iS"git push --force"')).toBe(true);
    expect(matchCmd(push, "env -uS git push")).toBe(true);

    expect(matchCmd(origin, "git push >& /dev/null origin")).toBe(true);
    expect(matchCmd(origin, "git push 1>& /dev/null origin")).toBe(true);
    expect(matchCmd(origin, "git push &> /dev/null origin")).toBe(true);
    expect(matchCmd(echo, "git push > && echo ok")).toBe(true);

    const parsed = parseShellSegments('env -iS "git push --dry-run && git push --force"');
    expect(parsed.segments).toHaveLength(2);
    expect(parsed.buildResidual?.([true, false])).toBe('env -iS "git push --force"');
    expect(parsed.buildResidual?.([true, true])).toBe("");
  });
});
