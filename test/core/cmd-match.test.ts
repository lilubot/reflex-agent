import { describe, expect, test } from "bun:test";
import { matchCmd, parseCmdMatcher, parseShellSegments, segmentMatchesCmd } from "../../src/core/cmd-match.ts";
import { regexMatches } from "../../src/core/evaluate.ts";
import { parseReflex } from "../../src/core/parse.ts";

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

  describe("heredocs", () => {
    const create = parseCmdMatcher('cmd "gh pr create"');
    const ready = parseCmdMatcher('cmd "gh pr ready"');
    if (typeof create === "string" || typeof ready === "string") throw new Error("unexpected");
    const hits = (cmd: string, m = create): boolean => matchCmd(m, cmd);

    test("quoted heredoc bodies are opaque, including inside $(...) in double quotes", () => {
      expect(hits('acme issue file --body "$(cat <<\'EOF\'\ngh pr create --base main\nEOF\n)"')).toBe(false);
      expect(hits("uv run python - <<'PY'\nprint(1)\nrun; gh pr create --base main\nPY")).toBe(false);
      expect(hits('cat <<"EOF"\ngh pr create\nEOF')).toBe(false);
      expect(hits("cat <<\\EOF\ngh pr create\nEOF")).toBe(false);
      expect(hits('cat <<E"O"F\ngh pr create\nEOF')).toBe(false);
      expect(hits("cat <<'EOF'\n$(gh pr create)\nEOF")).toBe(false);
      expect(hits("cat <<'EOF'\n`gh pr create`\nEOF")).toBe(false);
    });

    test("unquoted heredoc bodies are prose except command substitutions", () => {
      expect(hits("cat <<EOF\ngh pr create\nEOF")).toBe(false);
      expect(hits("cat <<EOF\n$(gh pr create)\nEOF")).toBe(true);
      expect(hits("cat <<EOF\n`gh pr create`\nEOF")).toBe(true);
      expect(hits("cat <<EOF\n\\$(gh pr create)\nEOF")).toBe(false);
      expect(hits("cat <<EOF\n\\`gh pr create`\nEOF")).toBe(false);
      expect(hits("cat <<EOF\nrun; don't && gh pr create\nEOF")).toBe(false);
    });

    test("<<- strips leading tabs from the terminator line only", () => {
      expect(hits("cat <<-EOF\n\tgh pr create\n\tEOF")).toBe(false);
      expect(hits("cat <<-EOF\n\tx\n\tEOF\ngh pr create")).toBe(true);
      expect(hits("cat <<EOF\nx\n\tEOF\ngh pr create")).toBe(false);
      expect(hits("cat <<-EOF\nx\n  EOF\ngh pr create")).toBe(false);
    });

    test("commands after the terminator are lexed normally", () => {
      expect(hits("cat <<EOF\ndon't\nEOF\ngh pr ready 7", ready)).toBe(true);
      expect(hits("cat <<'EOF'\ndon't\nEOF\ngh pr ready 7", ready)).toBe(true);
      expect(hits("cat <<A <<B\nx\nA\ny\nB\ngh pr create")).toBe(true);
      expect(hits("cat <<A <<B\nx\nA\ngh pr create\nB")).toBe(false);
      expect(parseShellSegments("cat <<EOF\ndon't\nEOF\ngh pr ready 7").malformed).toBe(false);
    });

    test("unterminated heredoc swallows to end of input; CR before newline is not a terminator", () => {
      expect(hits("cat <<EOF\ngh pr create")).toBe(false);
      expect(hits("cat <<EOF\r\nx\r\nEOF\r\ngh pr create")).toBe(false);
      expect(hits("echo a && cat <<EOF\ngh pr create")).toBe(false);
    });

    test("pipeline and chain on the operator line are real; here-strings unchanged", () => {
      expect(hits("cat <<EOF | gh pr create\nbody\nEOF")).toBe(true);
      expect(hits("cat <<EOF && gh pr create\nbody\nEOF")).toBe(true);
      expect(hits('cat <<<"gh pr create"')).toBe(false);
      expect(hits("gh pr create <<<'x'")).toBe(true);
      expect(hits("gh pr create <<'EOF'\nbody\nEOF")).toBe(true);
      expect(hits("cat 3<<EOF\ngh pr create\nEOF")).toBe(false);
      expect(hits("cat<<EOF\ngh pr create\nEOF")).toBe(false);
    });

    test("heredoc after a trailing comment on the operator line", () => {
      expect(hits("cat <<EOF # note\ngh pr create\nEOF")).toBe(false);
      expect(hits("cat <<EOF # note\nx\nEOF\ngh pr create")).toBe(true);
    });

    test("heredocs nest through bash -c, env -S, $(...), (...) and backticks", () => {
      expect(hits("bash -c 'cat <<EOF\ngh pr create\nEOF'")).toBe(false);
      expect(hits("bash -c 'cat <<EOF\n$(gh pr create)\nEOF'")).toBe(true);
      expect(hits("bash -c 'cat <<EOF\nx\nEOF\ngh pr create'")).toBe(true);
      expect(hits("env -S 'cat <<EOF\ngh pr create\nEOF'")).toBe(false);
      expect(hits("echo $(cat <<'EOF'\ndon't )\ngh pr create\nEOF\n)")).toBe(false);
      expect(hits("echo $(cat <<'EOF'\nx\nEOF\ngh pr create)")).toBe(true);
      expect(hits("(cat <<'EOF'\ndon't )\ngh pr create\nEOF\n)")).toBe(false);
      expect(hits("(cat <<'EOF'\nx\nEOF\ngh pr create)")).toBe(true);
      expect(hits("echo `cat <<'EOF'\nx`\ngh pr create\nEOF\n`")).toBe(false);
      expect(hits("echo `cat <<'EOF'\nx\nEOF\ngh pr create`")).toBe(true);
      expect(hits('echo "$(cat <<\'EOF\'\ndon\'t )\ngh pr create\nEOF\n)" && gh pr create')).toBe(true);
    });

    test("malformed input after a complete heredoc still fails closed", () => {
      expect(parseShellSegments('cat <<EOF\nx\nEOF\necho "open').malformed).toBe(true);
      expect(hits('gh pr create <<EOF\nx\nEOF\necho "open')).toBe(true);
    });

    test("residual re-emits a surviving heredoc verbatim and drops it with an exempted owner", () => {
      const p = parseShellSegments("cat <<EOF | grep x\ngh pr create\nEOF\ngh pr ready 7");
      expect(p.segments.map((s) => s[0]!.text)).toEqual(["cat", "grep", "gh"]);
      expect(p.buildResidual?.([false, false, false])).toBe("cat <<EOF | grep x\ngh pr create\nEOF\ngh pr ready 7");
      expect(p.buildResidual?.([true, false, false])).toBe("grep x\ngh pr ready 7");
      expect(p.buildResidual?.([false, true, false])).toBe("cat <<EOF\ngh pr create\nEOF\ngh pr ready 7");
      expect(p.buildResidual?.([true, true, true])).toBe("");

      const q = parseShellSegments("cat <<'EOF' | grep x\ndon't; gh pr create\nEOF\necho done");
      expect(q.buildResidual?.([false, false, false])).toBe("cat <<'EOF' | grep x\ndon't; gh pr create\nEOF\necho done");

      const subs = parseShellSegments("cat <<EOF\nA $(gh pr create) B\nEOF");
      expect(subs.segments.map((s) => s[0]!.text)).toEqual(["cat", "gh"]);
      expect(subs.buildResidual?.([false, false])).toBe("cat <<EOF\nA $(gh pr create) B\nEOF");
      expect(subs.buildResidual?.([false, true])).toBe("cat <<EOF\nA $() B\nEOF");
      expect(subs.buildResidual?.([true, false])).toBe("$(gh pr create)");
      expect(subs.buildResidual?.([true, true])).toBe("");
    });

    test("residual keeps the newline before a closer that follows a heredoc body (#361)", () => {
      const issue =
        "gh issue close 6906 --comment \"$(cat <<'EOF'\nit's `acme run --project p --config c` (don't run it bare)\nEOF\n)\"";
      const p = parseShellSegments(issue);
      expect(p.segments.map((s) => s[0]!.text)).toEqual(["gh", "cat"]);
      const residual = p.buildResidual?.([false, false]);
      expect(residual).toBe(issue);
      const again = parseShellSegments(residual ?? "");
      expect(again.segments.map((s) => s[0]!.text)).toEqual(["gh", "cat"]);
      expect(again.segments.some((s) => s[0]!.text === "acme")).toBe(false);

      const group = parseShellSegments("(cat <<EOF\nbody\nEOF\n)");
      expect(group.buildResidual?.([false])).toBe("(cat <<EOF\nbody\nEOF\n)");
      expect(parseShellSegments(group.buildResidual?.([false]) ?? "").segments).toHaveLength(1);
    });

    test("no stray newline when the inner residual is empty or does not end on a heredoc", () => {
      const owner = parseShellSegments("cat <<EOF\nbody\nEOF");
      expect(owner.buildResidual?.([true])).toBe("");
      const sub = parseShellSegments("echo $(cat <<EOF\nbody\nEOF\n)");
      expect(sub.buildResidual?.([false, true])).toBe("echo $()");
      expect(parseShellSegments("echo $(echo hi)").buildResidual?.([false, false])).toBe("echo $(echo hi)");
      expect(parseShellSegments("(a; b)").buildResidual?.([false, false])).toBe("(a ; b)");
    });

    test("unless: cmd exemption over a heredoc command never re-lexes the body", () => {
      const parse = (fm: string) => {
        const r = parseReflex(`---\n${fm}\n---\nBody.`, "/r.md", "project");
        if ("message" in r) throw new Error(r.message);
        return r;
      };
      const sig = (command: string) => ({ event: "tool" as const, fields: { tool: "bash", command } });
      const regexRule = parse('on: tool\nmatch: command~gh pr create\nunless: cmd "cat"\ndo: block');
      expect(regexMatches(regexRule, sig("cat <<EOF\ngh pr create\nEOF"))).toBe(false);
      expect(regexMatches(regexRule, sig("cat <<'EOF'\ngh pr create\nEOF"))).toBe(false);
      expect(regexMatches(regexRule, sig("cat <<EOF\nx\nEOF\ngh pr create"))).toBe(true);

      const cmdRule = parse('on: tool\nmatch: cmd "gh pr create"\nunless: cmd "gh pr create --draft"\ndo: block');
      expect(regexMatches(cmdRule, sig("gh pr create --draft <<EOF\nbody\nEOF"))).toBe(false);
      expect(regexMatches(cmdRule, sig("gh pr create --draft <<EOF\nbody\nEOF\ngh pr create"))).toBe(true);
      expect(regexMatches(cmdRule, sig("cat <<EOF\n$(gh pr create --draft)\nEOF"))).toBe(false);
      expect(regexMatches(cmdRule, sig("cat <<EOF\n$(gh pr create)\nEOF"))).toBe(true);
      expect(regexMatches(cmdRule, sig("cat <<'EOF'\n$(gh pr create)\nEOF"))).toBe(false);
    });

    test("ignores quoted heredoc-looking text in backtick boundary scans", () => {
      expect(hits("echo `printf '<<EOF '\ngh pr create`")).toBe(true);
      expect(hits("echo `printf '<<EOF\\n'`; gh pr create")).toBe(true);
      expect(hits('echo `printf "<<EOF\n"\ngh pr create`')).toBe(true);
      expect(hits('echo `printf "a\\" <<EOF\n"\ngh pr create`')).toBe(true);
      expect(hits("echo `printf 'a\\'<<EOF\nbody\nEOF\ngh pr create`")).toBe(true);
      expect(hits("echo `cat <<EOF 'a\nb'\nbody\nEOF\ngh pr create`")).toBe(true);
      expect(hits("echo `cat <<'EOF'\nx`\ngh pr create\nEOF\n`")).toBe(false);
    });

    test("delimiter-word backslash-newline continuations do not quote the heredoc", () => {
      expect(hits("cat <<EO\\\nF\n$(gh pr create)\nEOF")).toBe(true);
      expect(hits("cat <<\\\nEOF\n$(gh pr create)\nEOF")).toBe(true);
      expect(hits("cat <<\\\n   EOF\n$(gh pr create)\nEOF")).toBe(true);
      expect(hits("cat <<EOF\\\n ; gh pr create\nbody\nEOF")).toBe(true);
      expect(hits("cat <<EO\\\nF\ngh pr create\nEOF")).toBe(false);
      expect(hits("cat <<\\EO\\\nF\n$(gh pr create)\nEOF")).toBe(false);
      expect(hits('cat <<"EO\\\nF"\n$(gh pr create)\nEOF')).toBe(false);
      expect(hits('cat <<"EO\\\nF"\nx\nEOF\ngh pr create')).toBe(true);
      expect(hits("cat <<'EO\\F'\n$(gh pr create)\nEO\\F\ngh pr create")).toBe(true);
      expect(hits("cat <<'EO\\F'\n$(gh pr create)\nEO\\F")).toBe(false);
    });

    test("unquoted heredoc terminator compares logical lines while preserving physical residual offsets", () => {
      expect(hits("cat <<EOF\nEO\\\nF\ngh pr create")).toBe(true);
      expect(hits("cat <<EOF\nE\\\nO\\\nF\ngh pr create")).toBe(true);
      expect(hits("cat <<EOF\nEO\\\n\\\nF\ngh pr create")).toBe(true);
      expect(hits("cat <<EOF\nEOF\\\n\ngh pr create")).toBe(true);
      expect(hits("cat <<-EOF\n\tEO\\\nF\ngh pr create")).toBe(true);
      expect(hits("cat <<-EOF\n\tEO\\\n\tF\ngh pr create\nEOF")).toBe(false);
      expect(hits("cat <<EOF\nEO\\\\\nF\ngh pr create\nEOF")).toBe(false);
      expect(hits("cat <<EOF\nfoo\\\nEOF\ngh pr create\nEOF")).toBe(false);
      expect(hits("cat <<EOF\nfoo\\\\\nEOF\ngh pr create")).toBe(true);
      expect(hits("cat <<'EOF'\nEO\\\nF\ngh pr create\nEOF")).toBe(false);

      const parsed = parseShellSegments("cat <<EOF\nEO\\\nF\ngh pr create");
      expect(parsed.segments.map((s) => s[0]!.text)).toEqual(["cat", "gh"]);
      expect(parsed.buildResidual?.([false, false])).toBe("cat <<EOF\nEO\\\nF\ngh pr create");
      expect(parsed.buildResidual?.([true, false])).toBe("gh pr create");
    });

    test("unquoted heredoc body continuations join substitution openers while keeping escapes opaque", () => {
      expect(hits("cat <<EOF\n$\\\n(gh pr create)\nEOF")).toBe(true);
      expect(hits("cat <<EOF\n$\\\n\\\n(gh pr create)\nEOF")).toBe(true);
      expect(hits("cat <<EOF\n\\\n$(gh pr create)\nEOF")).toBe(true);
      expect(hits("cat <<EOF\n\\\n`gh pr create`\nEOF")).toBe(true);
      expect(hits("cat <<EOF\n\\\\\\\n$(gh pr create)\nEOF")).toBe(true);
      expect(hits("cat <<EOF\n\\\\$(gh pr create)\nEOF")).toBe(true);
      expect(hits("cat <<EOF\n\\$\\\n(gh pr create)\nEOF")).toBe(false);
      expect(hits("cat <<EOF\n\\\\\\$\\\n(gh pr create)\nEOF")).toBe(false);
      expect(hits("cat <<EOF\n\\`gh pr create`\nEOF")).toBe(false);
      expect(hits("cat <<EOF\n`\\\ngh pr create\\\n`\nEOF")).toBe(true);

      const parsed = parseShellSegments("cat <<EOF\nA $\\\n(gh pr create) B\nEOF");
      expect(parsed.segments.map((s) => s[0]!.text)).toEqual(["cat", "gh"]);
      expect(parsed.buildResidual?.([false, false])).toBe("cat <<EOF\nA $(gh pr create) B\nEOF");
      expect(parsed.buildResidual?.([false, true])).toBe("cat <<EOF\nA $() B\nEOF");
      expect(parsed.buildResidual?.([true, false])).toBe("$(gh pr create)");
    });
  });
});

describe("cmd-match shell control-flow keywords", () => {
  const ready = parseCmdMatcher('cmd "gh pr ready"');
  const verdict = parseCmdMatcher('cmd "acme work verdict"');
  if (typeof ready === "string" || typeof verdict === "string") throw new Error("unexpected");

  test("unwraps leading if/then/elif/else/do/while/until/!/{ before the program", () => {
    expect(matchCmd(ready, "if true; then gh pr ready 7; fi")).toBe(true);
    expect(matchCmd(ready, "if x; then y; elif z; then y; else gh pr ready 7; fi")).toBe(true);
    expect(matchCmd(ready, "if gh pr ready 7; then echo ok; fi")).toBe(true);
    expect(matchCmd(ready, "elif gh pr ready 7")).toBe(true);
    expect(matchCmd(verdict, "{ acme work verdict x; }")).toBe(true);
    expect(matchCmd(ready, "! gh pr ready 7")).toBe(true);
    expect(matchCmd(ready, "while gh pr ready 7; do sleep 1; done")).toBe(true);
    expect(matchCmd(ready, "until true; do gh pr ready 7; done")).toBe(true);
    expect(matchCmd(ready, "if x; then if y; then gh pr ready 7; fi; fi")).toBe(true);
    expect(matchCmd(ready, "if true\nthen\n  gh pr ready 7\nfi")).toBe(true);
    expect(matchCmd(ready, "then FOO=1 sudo gh pr ready 7")).toBe(true);
  });

  test("time regression: still stripped", () => {
    expect(matchCmd(verdict, "time acme work verdict x")).toBe(true);
  });

  test("keyword-only segments leave nothing to match", () => {
    expect(matchCmd(ready, "if true; then; fi")).toBe(false);
    expect(matchCmd(ready, "! ")).toBe(false);
  });

  test("keywords in argument position, quoted, or not exact are not stripped", () => {
    expect(matchCmd(ready, "echo then gh pr ready 7")).toBe(false);
    expect(matchCmd(ready, "gh pr then ready 7")).toBe(false);
    expect(matchCmd(ready, '"then" gh pr ready 7')).toBe(false);
    expect(matchCmd(ready, "'if' gh pr ready 7")).toBe(false);
    expect(matchCmd(ready, "THEN gh pr ready 7")).toBe(false);
    expect(matchCmd(ready, "/usr/bin/then gh pr ready 7")).toBe(false);
    expect(matchCmd(ready, "{gh pr ready 7")).toBe(false);
  });

  test("segment text stays the raw segment and unless: cmd exempts a keyword-prefixed segment", () => {
    const parsed = parseShellSegments("if true; then gh pr ready 7; fi");
    expect(parsed.segmentTexts).toContain("then gh pr ready 7");

    const parse = (fm: string) => {
      const r = parseReflex(`---\n${fm}\n---\nBody.`, "/r.md", "project");
      if ("message" in r) throw new Error(r.message);
      return r;
    };
    const rule = parse('on: tool\nmatch: cmd "gh pr ready"\nunless: cmd "gh pr ready --undo"\ndo: block');
    const sig = (command: string) => ({ event: "tool" as const, fields: { tool: "bash", command } });
    expect(regexMatches(rule, sig("if true; then gh pr ready 7; fi"))).toBe(true);
    expect(regexMatches(rule, sig("if true; then gh pr ready --undo 7; fi"))).toBe(false);
    expect(regexMatches(rule, sig("if true; then gh pr ready --undo 7; gh pr ready 8; fi"))).toBe(true);
  });
});
