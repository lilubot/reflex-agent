import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { evaluate } from "../../src/core/evaluate.ts";
import { inspectFlow, matcherHits } from "../../src/core/flow.ts";
import { parseReflex } from "../../src/core/parse.ts";
import { DEFAULT_CONFIG, type ActiveFlowRef, type Flow, type Reflex } from "../../src/types.ts";

const PACKS = join(import.meta.dir, "../../packs");

function loadRule(rel: string): Reflex {
  const path = join(PACKS, rel);
  const parsed = parseReflex(readFileSync(path, "utf8"), path, "pack");
  if ("message" in parsed) throw new Error(`${rel}: ${parsed.message}`);
  return parsed;
}

function loadFlow(rel: string): Flow {
  const path = join(PACKS, rel);
  const parsed = inspectFlow(readFileSync(path, "utf8"), path, "pack", true);
  if ("message" in parsed) throw new Error(`${rel}: ${parsed.message}`);
  return parsed.flow;
}

function fires(rule: Reflex, fields: Record<string, string>, activeFlows: ActiveFlowRef[], action: "block" | "ask" | "inject" = "block"): boolean {
  const verdict = evaluate([rule], { event: "tool", fields }, DEFAULT_CONFIG, { activeFlows });
  return action === "inject"
    ? verdict.inject.some((f) => f.reflex.id === rule.id)
    : verdict[action]?.reflex.id === rule.id;
}

describe("stdlib pack rule & flow matcher precision", () => {
  test.each([
    ["delegation-contract/delegation-director.md", "delegation-contract"],
    ["release-subroutines/pr-release-gate.md", "pr-release-gate"],
    ["ship-director/ship-director.md", "ship-director"],
    ["tdd-rail/tdd-rail.md", "tdd-rail"],
    ["ttl-checkpoint/approval-checkpoint.md", "ttl-checkpoint"],
  ])("%s: activation allows leading whitespace but not incidental mentions", (path, trigger) => {
    const flow = loadFlow(path);
    if (flow.start.event !== "prompt") throw new Error("expected prompt start");
    expect(matcherHits(flow.start.match, { text: ` \t run\t${trigger}` }, "text")).toBe(true);
    expect(matcherHits(flow.start.match, { text: `Please don't run ${trigger}` }, "text")).toBe(false);
    expect(matcherHits(flow.start.match, { text: `run ${trigger}-docs` }, "text")).toBe(false);
  });

  test("verify-latch: start matcher and block-ship-unverified precision", () => {
    const flow = loadFlow("verify-latch/verify-latch.md");
    const rule = loadRule("verify-latch/block-ship-unverified.md");
    if (flow.start.event !== "tool") throw new Error("expected tool start");
    expect(matcherHits(flow.start.match, { tool: "edit", path: "src/app.ts" }, "text")).toBe(true);
    expect(matcherHits(flow.start.match, { tool: "write", path: "lib/mod.py" }, "text")).toBe(true);
    expect(matcherHits(flow.start.match, { tool: "ast_edit", path: "cmd/main.go" }, "text")).toBe(true);
    expect(matcherHits(flow.start.match, { tool: "edit", path: "README.md" }, "text")).toBe(false);
    expect(matcherHits(flow.start.match, { tool: "edit", path: "package.json" }, "text")).toBe(false);
    expect(matcherHits(flow.start.match, { tool: "read", path: "src/app.ts" }, "text")).toBe(false);

    const active: ActiveFlowRef[] = [{ key: "pack/verify-latch", step: "verify" }];
    expect(fires(rule, { tool: "bash", command: "git commit -m 'fix: a'" }, active)).toBe(true);
    expect(fires(rule, { tool: "bash", command: "git -C sub push origin feat" }, active)).toBe(true);
    expect(fires(rule, { tool: "bash", command: " \tgit -c color.ui=never -C 'sub dir' push origin feat" }, active)).toBe(true);
    expect(fires(rule, { tool: "bash", command: "echo ok && git --git-dir .git --no-pager push origin feat" }, active)).toBe(true);
    expect(fires(rule, { tool: "bash", command: "gh pr create --fill" }, active)).toBe(true);
    expect(fires(rule, { tool: "bash", command: "pnpm publish" }, active)).toBe(true);
    expect(fires(rule, { tool: "bash", command: "echo git commit -m x" }, active)).toBe(false);
    expect(fires(rule, { tool: "bash", command: "git status" }, active)).toBe(false);
    expect(fires(rule, { tool: "bash", command: "git commit -m 'fix: a'" }, [])).toBe(false);
  });

  test("verify-latch recognizes standalone test and check commands", () => {
    const act = loadFlow("verify-latch/verify-latch.md").steps.find(({ name }) => name === "verify")!.act!;
    for (const command of [
      "npm run test", "pnpm run test", "bun run test", "pnpm -r test", "pnpm recursive run test",
      "pnpm --recursive test", "python -m pytest test/unit", "make test", "npx vitest run",
      "pnpm exec vitest run", "CI=1 NODE_ENV=test pnpm test", "pnpm typecheck",
      " \tCI=1\tpnpm\ttest", " \tuv run pytest test/unit",
    ]) {
      expect(matcherHits(act, { tool: "bash", command }, "text"), command).toBe(true);
    }
    for (const command of [
      "echo pnpm test", "pnpm tester", "pnpm test || true", "pnpm test; true", "pnpm test | tee log",
      "cd sub && pnpm test", "pnpm test &", "pnpm test\ntrue", "pnpm test $(true)", "pnpm lint",
      "pytest --help", "pnpm test -- --help", `pnpm test${" ".repeat(20_000)}|| true`,
    ]) {
      expect(matcherHits(act, { tool: "bash", command }, "text"), command).toBe(false);
    }
  });

  test("verification rails reject collection-only invocations and masked results", () => {
    for (const [path, steps] of [
      ["delegation-contract/subagent-verify-rail.md", ["check"]],
      ["delegation-contract/subagent-checklist.md", ["verify"]],
      ["verify-latch/verify-latch.md", ["verify"]],
      ["tdd-rail/tdd-child.md", ["repro", "repro-no-red", "green"]],
    ] as const) {
      const flow = loadFlow(path);
      for (const step of steps) {
        const act = flow.steps.find(({ name }) => name === step)!.act!;
        expect(matcherHits(act, { tool: "bash", command: "pytest test/unit.py" }, "text"), `${path} ${step}`).toBe(true);
        expect(matcherHits(act, { tool: "bash", command: "CI=1 pnpm test test/unit.ts" }, "text"), `${path} ${step}`).toBe(true);
        for (const command of [
          "pnpm test || true", "pnpm test; true", "pnpm test | tee log",
          "pytest --collect-only", "pytest test/unit.py --co", "pytest test/unit.py '--collectonly'",
          "uv run python -m pytest test/unit.py --collect-only", 'pytest test/unit.py "--collect-only"',
          "pytest test/unit.py -q --collect-only # collect",
          "pytest --help", 'pytest test/unit.py "-h"', "pytest --version",
        ]) {
          expect(matcherHits(act, { tool: "bash", command }, "text"), `${path} ${step}: ${command}`).toBe(false);
        }
      }
    }
  });

  test("tdd-rail: only conventional test locations and basenames are exempt", () => {
    const rule = loadRule("tdd-rail/block-impl-before-red.md");
    const repro: ActiveFlowRef[] = [{ key: "pack/tdd-child", step: "repro" }];
    const green: ActiveFlowRef[] = [{ key: "pack/tdd-child", step: "green" }];

    expect(fires(rule, { tool: "edit", path: "src/index.ts" }, repro)).toBe(true);
    expect(fires(rule, { tool: "write", path: "lib/parser.py" }, repro)).toBe(true);
    expect(fires(rule, { tool: "ast_edit", path: "app\\routes.ts" }, repro)).toBe(true);
    // Names containing "spec"/"test" as substrings in normal words or test-named parent temp dirs must STILL be blocked
    expect(fires(rule, { tool: "edit", path: "src/inspect.ts" }, repro)).toBe(true);
    expect(fires(rule, { tool: "edit", path: "src/latest.ts" }, repro)).toBe(true);
    expect(fires(rule, { tool: "edit", path: "/tmp/reflex-test-123/src/app.ts" }, repro)).toBe(true);
    expect(fires(rule, { tool: "edit", path: "src/spec-parser.ts" }, repro)).toBe(true);
    expect(fires(rule, { tool: "edit", path: "lib/test-runner.ts" }, repro)).toBe(true);
    expect(fires(rule, { tool: "edit", path: "src/index.test.ts" }, repro)).toBe(false);
    expect(fires(rule, { tool: "edit", path: "src/index.spec.ts" }, repro)).toBe(false);
    expect(fires(rule, { tool: "edit", path: "src/__tests__/index.ts" }, repro)).toBe(false);
    expect(fires(rule, { tool: "edit", path: "src/tests/helper.ts" }, repro)).toBe(true);
    expect(fires(rule, { tool: "edit", path: "src/test_helper.py" }, repro)).toBe(false);
    expect(fires(rule, { tool: "edit", path: "test/index.test.ts" }, repro)).toBe(false);
    expect(fires(rule, { tool: "edit", path: "test/src/helper.ts" }, repro)).toBe(true);
    expect(fires(rule, { tool: "edit", path: "tests/lib/mod.py" }, repro)).toBe(true);
    expect(fires(rule, { tool: "edit", path: "__tests__/app/a.ts" }, repro)).toBe(true);
    expect(fires(rule, { tool: "edit", path: "spec/src/a.ts" }, repro)).toBe(true);
    expect(fires(rule, { tool: "edit", path: "src/index.ts" }, green)).toBe(false);
    expect(fires(rule, { tool: "edit", path: "src/index.ts" }, [])).toBe(false);
  });

  test("release-subroutines: block-release-before-preflight gates all pre-publish steps", () => {
    const rule = loadRule("release-subroutines/block-release-before-preflight.md");
    const running: ActiveFlowRef[] = [{ key: "pack/pr-release-gate", step: "run-preflight" }];
    const publish: ActiveFlowRef[] = [{ key: "pack/pr-release-gate", step: "publish" }];

    expect(fires(rule, { tool: "bash", command: "gh pr create --fill" }, running)).toBe(true);
    expect(fires(rule, { tool: "bash", command: "git tag v1.0.0" }, running)).toBe(true);
    expect(fires(rule, { tool: "bash", command: " \tgit -P --git-dir=.git tag v1.0.0" }, running)).toBe(true);
    expect(fires(rule, { tool: "bash", command: "npm publish" }, running)).toBe(true);
    expect(fires(rule, { tool: "bash", command: "git status" }, running)).toBe(false);
    expect(fires(rule, { tool: "bash", command: "gh pr create --fill" }, publish)).toBe(false);
    expect(fires(rule, { tool: "bash", command: "gh pr create --fill" }, [])).toBe(false);
  });

  test("release acts preserve their original command scope", () => {
    const publish = loadFlow("release-subroutines/pr-release-gate.md").steps.find(({ name }) => name === "publish")!.act!;
    const ship = loadFlow("ship-director/ship-director.md").steps.find(({ name }) => name === "ship")!.act!;
    for (const [command, canPublish, canShip] of [
      ["gh pr create --fill", true, true],
      ["gh pr ready", true, true],
      ["gh pr merge", false, true],
      ["git tag v1", true, false],
      ["pnpm publish", true, false],
      ["git push origin feat", false, true],
      [" \tgit -c color.ui=never -C 'sub dir' tag v1", true, false],
      [" \tgit --no-pager -C sub push origin feat", false, true],
      ["git -C sub push origin feat || true", false, false],
    ] as const) {
      expect(matcherHits(publish, { tool: "bash", command }, "text"), command).toBe(canPublish);
      expect(matcherHits(ship, { tool: "bash", command }, "text"), command).toBe(canShip);
    }
  });

  test("delegation-contract: require-subagent-bind & subagent-forbid-nested-spawn precision", () => {
    const bindRule = loadRule("delegation-contract/require-subagent-bind.md");
    const nestedRule = loadRule("delegation-contract/subagent-forbid-nested-spawn.md");
    const dispatch: ActiveFlowRef[] = [{ key: "pack/delegation-director", step: "dispatch" }];

    expect(fires(bindRule, { tool: "task", content: "Do work without bind" }, dispatch)).toBe(true);
    expect(fires(bindRule, { tool: "Agent", content: "Do work without bind" }, dispatch)).toBe(true);
    expect(fires(bindRule, { tool: "agent_helper", content: "Do work without bind" }, dispatch)).toBe(false);
    // Inline prose mention is not a line-start reflex-bind directive
    expect(fires(bindRule, { tool: "task", content: "Please mention reflex-bind: write=/repo in docs" }, dispatch)).toBe(true);
    expect(fires(bindRule, { tool: "task", content: "Do work.\nreflex-bind: write=none" }, dispatch)).toBe(false);
    expect(fires(bindRule, { tool: "Agent", content: "Do work.\nreflex-bind: write=none" }, dispatch)).toBe(false);
    expect(fires(bindRule, { tool: "task", content: "Do work.\r\n  reflex-bind: flow=pack/subagent-checklist" }, dispatch)).toBe(false);
    expect(fires(bindRule, { tool: "task", content: "reflex-bind: write=/repo; flow=pack/subagent-checklist" }, dispatch)).toBe(false);
    expect(fires(bindRule, { tool: "task", content: "reflex-bind: flow=user/rail; write=C:\\repo" }, dispatch)).toBe(false);
    for (const content of [
      "", "reflex-bind: write=/", "reflex-bind: write=~relative", "reflex-bind: write=/repo;",
      "reflex-bind: flow=bad", "reflex-bind: write=/repo; extra=1",
      "reflex-bind: write=/repo; write=none", "reflex-bind: flow=user/rail; flow=pack/rail",
      "reflex-bind: write=none\nreflex-bind: flow=pack/subagent-checklist",
      "reflex-bind: write=none\n\u001e\nUnbound sibling",
    ]) {
      expect(fires(bindRule, { tool: "task", content }, dispatch), content).toBe(true);
    }
    expect(fires(bindRule, { tool: "task", content: "Second dispatch" }, [{ key: "pack/delegation-director", step: "review" }])).toBe(true);
    expect(fires(bindRule, { tool: "task", content: "Do work" }, [])).toBe(false);

    const railCheck: ActiveFlowRef[] = [{ key: "pack/subagent-verify-rail", step: "check" }];
    expect(fires(nestedRule, { tool: "task", content: "spawn", sub: "1" }, railCheck)).toBe(true);
    expect(fires(nestedRule, { tool: "Agent", content: "spawn", sub: "1" }, railCheck)).toBe(true);
    expect(fires(nestedRule, { tool: "agent_helper", content: "spawn", sub: "1" }, railCheck)).toBe(false);
    expect(fires(nestedRule, { tool: "task", content: "spawn" }, railCheck)).toBe(false); // requires sub
    expect(fires(nestedRule, { tool: "task", content: "spawn", sub: "1" }, [])).toBe(false);
  });

  test("quarantine-latch: start matcher, freeze-writes-in-quarantine, ask-shell-in-quarantine", () => {
    const flow = loadFlow("quarantine-latch/quarantine-latch.md");
    const freezeRule = loadRule("quarantine-latch/freeze-writes-in-quarantine.md");
    const askRule = loadRule("quarantine-latch/ask-shell-in-quarantine.md");
    if (flow.start.event !== "tool") throw new Error("expected tool start");

    expect(matcherHits(flow.start.match, { tool: "edit", path: "migrations/001.sql" }, "text")).toBe(true);
    expect(matcherHits(flow.start.match, { tool: "write", path: "infra\\main.tf" }, "text")).toBe(true);
    expect(matcherHits(flow.start.match, { tool: "edit", path: "deploy/prod.yaml" }, "text")).toBe(true);
    expect(matcherHits(flow.start.match, { tool: "edit", path: "secrets/keys.env" }, "text")).toBe(true);
    expect(matcherHits(flow.start.match, { tool: "edit", path: "src/migrations_note.md" }, "text")).toBe(false);
    expect(matcherHits(flow.start.match, { tool: "read", path: "migrations/001.sql" }, "text")).toBe(false);

    const freeze: ActiveFlowRef[] = [{ key: "pack/quarantine-latch", step: "freeze" }];
    const review: ActiveFlowRef[] = [{ key: "pack/quarantine-latch", step: "review" }];
    expect(fires(freezeRule, { tool: "edit", path: "src/app.ts" }, freeze)).toBe(true);
    expect(fires(freezeRule, { tool: "edit", path: "migrations/001.sql" }, freeze)).toBe(false);
    expect(fires(freezeRule, { tool: "edit", path: "src/app.ts" }, review)).toBe(false);

    expect(fires(askRule, { tool: "bash", command: "git push origin feat" }, freeze, "ask")).toBe(true);
    expect(fires(askRule, { tool: "bash", command: "terraform apply -auto-approve" }, review, "ask")).toBe(true);
    expect(fires(askRule, { tool: "bash", command: "echo git push" }, review, "ask")).toBe(false);
    expect(fires(askRule, { tool: "bash", command: "git diff" }, freeze, "ask")).toBe(false);

    const shellFreeze = loadRule("quarantine-latch/freeze-shell-writes-in-quarantine.md");
    const redirectFreeze = loadRule("quarantine-latch/freeze-shell-redirection-in-quarantine.md");
    const frozen = (command: string, active: ActiveFlowRef[]) =>
      [shellFreeze, redirectFreeze].some(rule => fires(rule, { tool: "bash", command }, active));
    for (const command of [
      "printf x > src/app.ts", "echo x >> src/app.ts", "cat input &>log", "exec 3<>state",
      "sudo -u worker -- env MODE=test rm -rf build", "builtin printf x >out",
      "env -i MODE=test command mv old new", "cp data new", "printf x | tee out",
      "sed -i.bak 's/x/y/' src/app.ts", "perl -pi -e 's/x/y/' src/app.ts",
    ]) {
      expect(frozen(command, freeze), command).toBe(true);
      expect(frozen(command, review), command).toBe(false);
    }
    for (const command of [
      "printf '%s' 'x > y'", 'echo "x > y"', "sed -n 'p' src/app.ts",
      "git diff --stat 2>&1", "git status >/dev/null", "cat <input", "env MODE=test git status",
      "command -v rm", "sed -n 's/ -i /x/p' src/app.ts",
    ]) {
      expect(frozen(command, freeze), command).toBe(false);
    }
    for (const command of [
      " \tsudo -u worker -- rm -rf build", "builtin command rm file",
      "env -i MODE=test chmod u+w file", "env MODE=test /bin/mv old new",
      "git --no-pager -c color.ui=never reset --hard",
    ]) {
      expect(fires(askRule, { tool: "bash", command }, review, "ask"), command).toBe(true);
    }
    expect(fires(askRule, { tool: "bash", command: "sudo env MODE=test git status" }, review, "ask")).toBe(false);
    expect(fires(askRule, { tool: "bash", command: "command -V chmod" }, review, "ask")).toBe(false);
  });

  test("ttl-checkpoint & ship-director: R1 negated step guard and inject precision", () => {
    const deployGate = loadRule("ttl-checkpoint/gate-deploy-without-checkpoint.md");
    const shipGate = loadRule("ship-director/gate-ship-director.md");
    const shipInject = loadRule("ship-director/inject-delegate-rail.md");

    expect(fires(deployGate, { tool: "bash", command: "kubectl apply -f x.yaml" }, [{ key: "pack/approval-checkpoint", step: "checkpoint" }])).toBe(true);
    for (const command of ["deploy prod", " \tdeploy prod", "echo ready && \tdeploy prod"]) {
      expect(fires(deployGate, { tool: "bash", command }, [{ key: "pack/approval-checkpoint", step: "checkpoint" }])).toBe(true);
    }
    expect(fires(deployGate, { tool: "bash", command: "kubectl apply -f x.yaml" }, [{ key: "pack/approval-checkpoint", step: "execute" }])).toBe(false);
    expect(fires(deployGate, { tool: "bash", command: "echo deploy" }, [{ key: "pack/approval-checkpoint", step: "checkpoint" }])).toBe(false);

    expect(fires(shipGate, { tool: "bash", command: "git push origin feat" }, [{ key: "pack/ship-director", step: "tdd" }])).toBe(true);
    expect(fires(shipGate, { tool: "bash", command: " \tgit --no-pager --git-dir .git push origin feat" }, [{ key: "pack/ship-director", step: "tdd" }])).toBe(true);
    expect(fires(shipGate, { tool: "bash", command: "gh pr create" }, [{ key: "pack/ship-director", step: "preflight" }])).toBe(true);
    expect(fires(shipGate, { tool: "bash", command: "git push origin feat" }, [{ key: "pack/ship-director", step: "ship" }])).toBe(false);
    expect(fires(shipGate, { tool: "bash", command: "git push origin feat" }, [])).toBe(false);

    expect(fires(shipInject, { tool: "task", content: "help" }, [{ key: "pack/ship-director", step: "tdd" }], "inject")).toBe(true);
    expect(fires(shipInject, { tool: "Agent", content: "help" }, [{ key: "pack/ship-director", step: "tdd" }], "inject")).toBe(true);
    expect(fires(shipInject, { tool: "agent_helper", content: "help" }, [{ key: "pack/ship-director", step: "tdd" }], "inject")).toBe(false);
    expect(fires(shipInject, { tool: "bash", command: "task" }, [{ key: "pack/ship-director", step: "tdd" }], "inject")).toBe(false);
    expect(fires(shipInject, { tool: "task", content: "help" }, [], "inject")).toBe(false);
  });

  test("subagent-bind & git-safety regression cases (multi -C/global git flags, multi-refspec force-push, git clean flags)", () => {
    const roShell = loadRule("subagent-bind/block-read-only-shell.md");
    for (const outside of [
      "bash git -C a -C b commit -m x",
      "bash git --no-pager commit -m x",
      "bash git -c user.name=x -C a push",
      "bash git -P commit -m x",
    ]) {
      const v = evaluate([roShell], { event: "tool", fields: { tool: "bash", outside } }, DEFAULT_CONFIG);
      expect(v.fired.some((f) => f.reflex.id === "block-read-only-shell"), outside).toBe(true);
    }
    expect(
      evaluate([roShell], { event: "tool", fields: { tool: "bash", outside: "bash git -C a -C b log --oneline" } }, DEFAULT_CONFIG).fired,
    ).toEqual([]);

    const askPush = loadRule("git-safety/ask-force-push.md");
    const blockMain = loadRule("git-safety/block-force-push-main.md");
    for (const [command, expected] of [
      ["git push -f origin main:feature", "ask"],
      ["git push -f origin \"main\":feature", "ask"],
      ["git push -f origin feature # update main", "ask"],
      ["git push -f origin feature && git checkout main", "ask"],
      ['git push origin +HEAD:"main":feature', "ask"],
      ['git push -f origin feature && echo +HEAD:"main"', "ask"],
      ["git push -f origin main:feature main", "block"],
      ["git push -f origin +main:feature refs/heads/main", "block"],
      ["git push -f origin main:feature +feature:main", "block"],
      ['git push -f origin "main:feature" main', "block"],
      ["git push -f origin main:main", "block"],
      ["git push -f origin main:refs/heads/main", "block"],
      ['git push origin +HEAD:"main"', "block"],
      ["git push origin +HEAD:'main'", "block"],
      ['git push origin +HEAD:"refs/heads/main"', "block"],
      ['git push origin "+HEAD:main"', "block"],
      ['git push origin +"main"', "block"],
      ['git push +HEAD:"main"', "block"],
      ['git push +"main"', "block"],
      ["git push +main", "block"],
    ] as const) {
      const v = evaluate([askPush, blockMain], { event: "tool", fields: { tool: "bash", command } }, DEFAULT_CONFIG);
      const got = v.block ? "block" : v.ask ? "ask" : "none";
      expect(got, command).toBe(expected);
    }

    const askClean = loadRule("git-safety/ask-git-clean.md");
    for (const [command, expected] of [
      ["git clean --force -n", "none"],
      ["git clean --force --dry-run", "none"],
      ["git clean -fdn", "none"],
      ['git clean -f -e "a b" -n', "none"],
      ["git clean -f -e 'a b' -n", "none"],
      ['git clean -f --exclude="a b" -n', "none"],
      ['git clean -f -e "foo\\\\" -n', "none"],
      ['git clean -f -e "foo\\" -n"', "ask"],
      ['git clean -f -e "a\\" -n"', "ask"],
      ['git clean -f --exclude="foo\\" -n"', "ask"],
      ["git clean -f -e foo\\ -n", "ask"],
      ['git clean -f -e foo" -n"', "ask"],
      ["git clean -f -e -node", "ask"],
      ["git clean --exclude -n -f", "ask"],
      ["git clean -f -e x; -n", "ask"],
      ["git clean -f -e x && -n", "ask"],
      ["git clean -f -en", "ask"],
      ["git clean -f\n-n", "ask"],
    ] as const) {
      const v = evaluate([askClean], { event: "tool", fields: { tool: "bash", command } }, DEFAULT_CONFIG);
      const got = v.ask ? "ask" : "none";
      expect(got, JSON.stringify(command)).toBe(expected);
    }
  });
});
