import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { replaySession, replaySessionPack } from "../../scripts/flow-replay-omp.ts";
import type { PackArtifact } from "../../scripts/flow-replay.ts";

const FLOW = `---
flow: 1
start: prompt text~go
---
## facts
stage: a|done

## closed
when: stage=done
terminal: done
Done.

## first
when: stage=a|?
act: command~^tool finish\\b
ok: => stage=done
Run tool finish.
`;

const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });
const say = (text: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
const call = (id: string, command: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] } });
const result = (id: string, text: string) => ({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: "bash", content: text, isError: false } });

const ACT_OK = readFileSync(join(import.meta.dir, "../../conformance/flows/act-ok.md"), "utf8");
const calls = (...cs: [string, string][]) => ({ type: "message", message: { role: "assistant", content: cs.map(([id, command]) => ({ type: "toolCall", id, name: "bash", arguments: { command } })) } });

describe("flow_replay_omp", () => {
  test("rejects a malformed flow even beside a valid rule", () => {
    const rule = { path: "guard.md", content: "---\non: prompt\nmatch: text~go\nstate: active\ndo: block\n---\nStop.\n" };
    const broken = { path: "broken.md", content: "---\nflow: 1\n---\nNo steps.\n" };
    expect(() => replaySessionPack([rule, broken], [user("go")])).toThrow("broken.md");
    expect(replaySessionPack([rule], [user("go")])).toMatchObject({ done: false, ruleDivergences: [{ rule: "pack/guard" }] });
  });

  test("completion uses the active flow identity, not an unstarted flow's same-named terminal", () => {
    const terminal = FLOW.replace("text~go", "text~other").replace("## closed", "## first").split("\n## first\nwhen: stage=a")[0]!;
    expect(replaySessionPack([{ path: "waiting.md", content: FLOW }, { path: "terminal.md", content: terminal }], [user("go")]))
      .toMatchObject({ done: false, finalFlow: "pack/waiting", finalStep: "first" });
  });

  test("recorded idle time expires a flow TTL, unless replay time is fixed", () => {
    const flow = ACT_OK.replace("start: prompt text~begin batch", "start: prompt text~begin batch\nttl: 1s");
    const pack = [{ path: "ttl.md", content: flow }];
    const rows = [
      { ...user("begin batch"), timestamp: "2026-01-01T00:00:00.000Z" },
      { ...call("read", "tool read"), timestamp: "2026-01-01T00:00:00.100Z" },
      { ...result("read", '{"end": true}'), timestamp: "2026-01-01T00:00:00.200Z" },
      { ...call("finish", "tool finish"), timestamp: "2026-01-01T00:00:02.000Z" },
      { ...result("finish", "ok"), timestamp: "2026-01-01T00:00:02.100Z" },
    ];
    expect(replaySessionPack(pack, rows)).toMatchObject({ done: false, flowDivergences: [expect.objectContaining({ kind: "act", index: 2, step: "open" }), expect.objectContaining({ kind: "stop" })] });
    expect(replaySessionPack(pack, rows, new Map(), { now: 10 })).toMatchObject({ done: true, flowDivergences: [] });
  });

  test("a non-finite recorded timestamp is diagnostic rather than completion evidence", () => {
    const rows = [user("go"), { ...call("c1", "tool finish"), timestamp: Infinity }, result("c1", "ok")];
    expect(replaySession(FLOW, rows)).toMatchObject({
      done: false, diagnostics: ["invalid replay timestamp on assistant row: expected a finite number or date"],
    });
  });

  test.each(["tools", "session_tools"])("OMP replay Stop sees live tool lines in %s across model rounds", (field) => {
    const pack = [{ path: "stop-test.md", content: `---\non: stop\nmatch: ${field}~^bash npm test$\ndo: block\nonce: session\nstate: active\n---\nVerify first.\n` }];
    const rep = replaySessionPack(pack, [user("work"), call("c1", "npm test"), result("c1", "ok"), say("Done.")], new Map(), { respectShadow: true });
    expect(rep.ruleDivergences.map((d) => d.rule)).toEqual(["pack/stop-test"]);
  });

  test.each(["block", "ask"])("OMP replay spends once: session only after delivering a %s", (action) => {
    const rows = [user("work"), call("c1", "npm test"), call("c2", "npm test")];
    const rule = (path: string, once = "", state = "active") => ({
      path, content: `---\non: tool\nmatch: command~^npm test$\ndo: ${action}\nstate: ${state}\n${once}---\nVerify first.\n`,
    });
    const replay = (...pack: PackArtifact[]) => replaySessionPack(pack, rows, new Map(), { respectShadow: true }).ruleDivergences
      .map((d) => [d.rule, d.action, d.index]);
    const once = rule("guard.md", "once: session\n");
    const shadow = rule("shadow.md", "once: session\n", "shadow");
    expect(replay(shadow, once)).toEqual([["pack/guard", action, 1]]);
    expect(replay(rule("guard.md"))).toEqual([["pack/guard", action, 1], ["pack/guard", action, 2]]);
    expect(replay(once, rule("fallback.md", "once: session\n"))).toEqual([["pack/guard", action, 1], ["pack/fallback", action, 2]]);
  });

  test("one step per batch: a result while another call of the batch is in flight delivers no step (SPEC §13.6)", () => {
    // conformance ok-admit-step: two reads in one batch; the first result moves to "work", the last to "finish".
    const rows = [
      user("begin batch"),
      calls(["c1", "tool read"], ["c2", "tool read"]),
      result("c2", '{"duplicate": false, "end": false}'),
      result("c1", '{"duplicate": false, "end": true}'),
      say("Next."),
    ];
    const out = replaySession(ACT_OK, rows);
    expect(out.superseded).toBe(0);
    expect(out.deliveries).toBe(2); // "open" at the prompt, "finish" after the batch
  });

  test("a session that ends at a non-terminal step records the host's stop-time would-block", () => {
    const out = replaySession(FLOW, [user("go"), say("All done.")]);
    expect(out.done).toBe(false);
    expect(out.divergences).toContain("first :: stop at a non-terminal step");
  });

  test("a session that finishes the flow has no stop-time divergence", () => {
    const out = replaySession(FLOW, [user("go"), call("c1", "tool finish"), result("c1", "ok"), say("All done.")]);
    expect(out.done).toBe(true);
    expect(out.divergences.filter((d) => d.includes("stop at a non-terminal step"))).toEqual([]);
  });

  test("replaySessionPack handles R2 path/content, R1 when: flow:, and R5 session_init subagent isolation", () => {
    const pack = [
      {
        path: "mig.md",
        content: [
          "---",
          "flow: 1",
          "start: tool tool~^edit$,path~^migrations/",
          "---",
          "## facts",
          "checked: yes",
          "## check",
          "when: checked=?",
          "act: tool~^bash$,command~^pnpm test$",
          "ok: => checked=yes",
          "Run pnpm test.",
          "## fin",
          "when: checked=yes",
          "terminal: done",
          "Done.",
        ].join("\n"),
      },
      {
        path: "gate-task.md",
        content: "---\non: tool\nmatch: tool~^task$,content~^(?![\\s\\S]*reflex-bind:)\nwhen: flow:pack/mig#check\ndo: block\n---\nInclude reflex-bind.\n",
      },
      {
        path: "sub-ro.md",
        content: "---\non: tool\nmatch: outside~(?:^|\\n)(?:edit|write|ast_edit)\\s\nwhen: sub\ndo: block\n---\nRead-only subagent.\n",
      },
    ];

    const mainOk = replaySessionPack(pack, [
      user("update"),
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "migrations/001.sql" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "e1", toolName: "edit", content: "ok", isError: false } },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "task", arguments: { context: "work", tasks: [{ task: "check\nreflex-bind: write=none" }] } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "t1", toolName: "task", content: "ok", isError: false } },
      call("c2", "pnpm test"),
      result("c2", "ok"),
      say("Done."),
    ]);
    expect(mainOk.done).toBe(true);
    expect(mainOk.ruleDivergences).toEqual([]);

    const subRows = [
      { type: "session_init", task: "Inspect.\nreflex-bind: write=none" },
      user("Inspect."),
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "s1", name: "edit", arguments: { path: "src/a.ts" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "s1", toolName: "edit", content: "ok", isError: false } },
      say("Done."),
    ];
    const subRep = replaySessionPack(pack, subRows);
    expect(subRep.ruleDivergences).toHaveLength(1);
    expect(subRep.ruleDivergences[0]?.rule).toBe("pack/sub-ro");
    expect(subRep.divergences.some((d) => d.includes("stop at a non-terminal step"))).toBe(false);
  });

  test("Director incomplete run reports done=false after child pops, and re-entry after done resets done", () => {
    const dirPack = [
      {
        path: "child.md",
        content: [
          "---",
          "flow: 1",
          "start: parent",
          "state: shadow",
          "---",
          "## facts",
          "verified: yes",
          "## verify",
          "when: verified=?",
          "act: tool~^bash$,command~^bun test\\b",
          "ok: => verified=yes",
          "Run bun test.",
          "## cdone",
          "when: verified=yes",
          "terminal: done",
          "Child done.",
        ].join("\n"),
      },
      {
        path: "director.md",
        content: [
          "---",
          "flow: 1",
          "start: prompt text~\\bship\\b",
          "state: shadow",
          "---",
          "## facts",
          "pushed: yes",
          "## sub",
          "when: child=?",
          "run: pack/child",
          "Run child.",
          "## push",
          "when: child=done, pushed=?",
          "act: tool~^bash$,command~^git push\\b",
          "ok: => pushed=yes",
          "Push branch.",
          "## done",
          "when: pushed=yes",
          "terminal: done",
          "Done.",
        ].join("\n"),
      },
    ];

    const incomplete = replaySessionPack(dirPack, [
      user("ship it"),
      call("c1", "bun test"),
      result("c1", "PASS"),
      say("Stopped before push."),
    ]);
    expect(incomplete.done).toBe(false);
    expect(incomplete.finalStep).toBe("push");
    expect(incomplete.divergences).toContain("push :: stop at a non-terminal step");

    // Re-entry after completion: first tool completes, second tool re-enters and stalls -> done=false
    const reentryFlow = FLOW.replace("start: prompt text~go", "start: tool command~^tool begin\\b");
    const reentryStall = replaySessionPack(
      [{ path: "reentry.md", content: reentryFlow }],
      [
        user("work"),
        call("c1", "tool begin"),
        result("c1", "ok"),
        call("c2", "tool finish"),
        result("c2", "ok"),
        call("c3", "tool begin"),
        result("c3", "ok"),
        say("Stopped after re-entry."),
      ],
    );
    expect(reentryStall.done).toBe(false);
    expect(reentryStall.finalStep).toBe("first");
  });

  test("shadowActiveFlows settles start: parent pushes before evaluating on: prompt and start: tool rules", () => {
    const promptDirectorPack = [
      {
        path: "child.md",
        content: "---\nflow: 1\nstart: parent\nstate: shadow\n---\n## facts\nv: yes\n## verify\nwhen: v=?\nact: tool~^bash$,command~^bun test\\b\nok: => v=yes\nVerify.\n## cdone\nwhen: v=yes\nterminal: done\nDone.\n",
      },
      {
        path: "director.md",
        content: "---\nflow: 1\nstart: prompt text~\\bship\\b\nstate: shadow\n---\n## facts\np: yes\n## sub\nwhen: child=?\nrun: pack/child\nSub.\n## push\nwhen: child=done, p=?\nact: tool~^bash$,command~^git push\\b\nok: => p=yes\nPush.\n## done\nwhen: p=yes\nterminal: done\nDone.\n",
      },
      {
        path: "prompt-rule.md",
        content: "---\non: prompt\nmatch: text~\\bship\\b\nwhen: flow:pack/child#verify\ndo: block\nstate: shadow\n---\nChild verify active on prompt.\n",
      },
    ];
    const pRep = replaySessionPack(promptDirectorPack, [user("ship it"), say("Stopped.")]);
    expect(pRep.ruleDivergences.some((d) => d.rule === "pack/prompt-rule")).toBe(true);

    const toolDirectorPack = [
      promptDirectorPack[0]!,
      {
        path: "director.md",
        content: "---\nflow: 1\nstart: tool tool~^edit$\nstate: shadow\n---\n## facts\np: yes\n## sub\nwhen: child=?\nrun: pack/child\nSub.\n## push\nwhen: child=done, p=?\nact: tool~^bash$,command~^git push\\b\nok: => p=yes\nPush.\n## done\nwhen: p=yes\nterminal: done\nDone.\n",
      },
      {
        path: "tool-rule.md",
        content: "---\non: tool\nmatch: tool~^edit$\nwhen: flow:pack/child#verify\ndo: block\nstate: shadow\n---\nChild verify active on start: tool.\n",
      },
    ];
    const tRep = replaySessionPack(toolDirectorPack, [
      user("edit file"),
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "src/a.ts" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "e1", toolName: "edit", content: "ok", isError: false } },
      say("Stopped."),
    ]);
    expect(tRep.ruleDivergences.some((d) => d.rule === "pack/tool-rule")).toBe(true);
  });
});
