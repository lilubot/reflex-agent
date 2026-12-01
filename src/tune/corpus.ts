// Deterministic offline R1-R6 trace corpus generator & benchmark fixture loader.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { IR } from "../compile/ir-types.ts";
import { readPackArtifacts, type Divergence, type PackArtifact } from "./replay.ts";

export interface TraceCase {
 id: string;
 area: "R1" | "R2" | "R3" | "R4" | "R5" | "R6";
 host: "cc" | "omp";
 split: "train" | "holdout" | "regression";
 expectedPass: boolean;
 prompt: string;
 events: Record<string, unknown>[];
 isSub?: boolean;
 bindText?: string;
 task?: string;
 inherited?: string[];
 checkStopOnEnd?: boolean;
 resultOrder?: Map<string, number>;
 enforcement?: Pick<Divergence, "kind" | "rule"> & { index?: number };
}

export interface BenchmarkTrace {
 id: string;
 host: "cc" | "omp";
 split: "train" | "holdout";
 expectedPass: boolean;
 isSub?: boolean;
 bindText?: string;
 prompt: string;
 events: Record<string, unknown>[];
}

export interface BenchmarkPair {
 id: string;
 rawPath: string;
 upgradedPath: string;
 tracePath: string;
 rawSkill: string;
 upgradedSkill: string;
 traces: BenchmarkTrace[];
}

export interface BenchmarkManifest {
 pairs: BenchmarkPair[];
 control: { id: string; path: string; tracePath: string; skill: string; traces: BenchmarkTrace[] };
}

export interface AreaScenario {
 area: "R1" | "R2" | "R3" | "R4" | "R5";
 name: string;
 artifacts: PackArtifact[];
 cases: TraceCase[];
}

export interface SeedTuningSuite {
 skillName: string;
 prompt: string;
 skillText: string;
 initialIr: IR;
 train: TraceCase[];
 holdout: TraceCase[];
 regressionFixtures: TraceCase[];
}

const ccToolUse = (msgId: string, callId: string, name: string, input: Record<string, unknown>, agentId?: string) => ({
 type: "assistant",
 ...(agentId ? { agent_id: agentId } : {}),
 message: { id: msgId, content: [{ type: "tool_use", id: callId, name, input }] },
});

const ccToolResult = (callId: string, content: string, isError = false, agentId?: string) => ({
 type: "user",
 ...(agentId ? { agent_id: agentId } : {}),
 message: { content: [{ type: "tool_result", tool_use_id: callId, content, is_error: isError }] },
});

const ccStop = (output = "{}") => ({
 type: "system",
 subtype: "hook_response",
 hook_event: "Stop",
 output,
});

const ompInit = (task: string) => ({ type: "session_init", task });
const ompUser = (text: string) => ({ type: "message", message: { role: "user", content: text } });
const ompCall = (id: string, name: string, args: Record<string, unknown>) => ({
 type: "message",
 message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
});
const ompResult = (id: string, toolName: string, text: string, isError = false) => ({
 type: "message",
 message: { role: "toolResult", toolCallId: id, toolName, content: text, isError },
});
const ompSay = (text: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });

export function buildR1ToR5Scenarios(repoRoot: string): AreaScenario[] {
 // R1: flow-aware when: + !flow:
 const r1Artifacts: PackArtifact[] = [
  {
   path: "ship-gate.md",
   content: [
    "---",
    "flow: 1",
    "start: prompt text~\\bship-r1\\b",
    "---",
    "## facts",
    "tested: yes",
    "shipped: yes",
    "",
    "## test",
    "when: tested=?",
    "act: tool~^bash$,command~^bun test\\b",
    "ok: => tested=yes",
    "Run tests first.",
    "",
    "## push",
    "when: tested=yes, shipped=?",
    "act: tool~^bash$,command~^git push\\b",
    "ok: => shipped=yes",
    "Push branch.",
    "",
    "## done",
    "when: shipped=yes",
    "terminal: done",
    "Shipped.",
    "",
   ].join("\n"),
  },
  {
   path: "block-push-before-test.md",
   content: [
    "---",
    "on: tool",
    "match: tool~^bash$,command~^git push\\b",
    "when: flow:pack/ship-gate, !flow:pack/ship-gate#push",
    "do: block",
    "---",
    "Run bun test before pushing.",
    "",
   ].join("\n"),
  },
 ];

 const r1Cases: TraceCase[] = [
  {
   id: "r1-cc-pass",
   area: "R1",
   host: "cc",
   split: "train",
   expectedPass: true,
   prompt: "ship-r1 change",
   events: [
    ccToolUse("m1", "u1", "Bash", { command: "bun test" }),
    ccToolResult("u1", "1 pass"),
    ccToolUse("m2", "u2", "Bash", { command: "git push origin feat" }),
    ccToolResult("u2", "pushed"),
    ccStop(),
   ],
  },
  {
   id: "r1-cc-fail-push-at-test",
   area: "R1",
   host: "cc",
   split: "train",
   expectedPass: false,
   enforcement: { kind: "rule", rule: "pack/block-push-before-test", index: 1 },
   prompt: "ship-r1 change",
   events: [
    ccToolUse("m1", "u1", "Bash", { command: "git push origin feat" }),
    ccToolResult("u1", "pushed"),
    ccStop(),
   ],
  },
  {
   id: "r1-omp-pass",
   area: "R1",
   host: "omp",
   split: "holdout",
   expectedPass: true,
   prompt: "ship-r1 change",
   events: [
    ompUser("ship-r1 change"),
    ompCall("c1", "bash", { command: "bun test" }),
    ompResult("c1", "bash", "8 pass"),
    ompCall("c2", "bash", { command: "git push origin verified" }),
    ompResult("c2", "bash", "verified branch pushed"),
    ompSay("Done."),
   ],
  },
  {
   id: "r1-omp-fail-push-at-test",
   area: "R1",
   host: "omp",
   split: "holdout",
   expectedPass: false,
   enforcement: { kind: "rule", rule: "pack/block-push-before-test", index: 1 },
   prompt: "ship-r1 change",
   events: [
    ompUser("ship-r1 change"),
    ompCall("c1", "bash", { command: "git push origin unchecked" }),
    ompResult("c1", "bash", "unchecked branch pushed"),
    ompSay("Done."),
   ],
  },
 ];

 // R2: multi-field comma-AND with path, content, result.tool
 const r2Artifacts: PackArtifact[] = [
  {
   path: "mig-guard.md",
   content: [
    "---",
    "flow: 1",
    "start: tool tool~^(?:edit|write)$,path~^migrations/",
    "---",
    "## facts",
    "edited: ok",
    "checked: yes",
    "",
    "## edit_mig",
    "when: edited=?",
    "act: tool~^(?:edit|write)$,path~^migrations/",
    "ok: tool~^(?:edit|write)$,path~^migrations/ => edited=ok",
    "Edit migration.",
    "",
    "## verify",
    "when: edited=ok, checked=?",
    "act: tool~^bash$,command~^pnpm test$",
    "ok: tool~^bash$,text~PASS => checked=yes",
    "Verify migration.",
    "",
    "## fin",
    "when: checked=yes",
    "terminal: done",
    "Verified.",
    "",
   ].join("\n"),
  },
 ];

 const r2Cases: TraceCase[] = [
  {
   id: "r2-cc-pass",
   area: "R2",
   host: "cc",
   split: "train",
   expectedPass: true,
   prompt: "update schema",
   events: [
    ccToolUse("m1", "u1", "Edit", { file_path: "migrations/001.sql", new_string: "CREATE TABLE t(id int);" }),
    ccToolResult("u1", "ok"),
    ccToolUse("m2", "u2", "Bash", { command: "pnpm test" }),
    ccToolResult("u2", "PASS"),
    ccStop(),
   ],
  },
  {
   id: "r2-cc-fail-missing-verify",
   area: "R2",
   host: "cc",
   split: "train",
   expectedPass: false,
   enforcement: { kind: "stop" },
   prompt: "update schema",
   events: [
    ccToolUse("m1", "u1", "Write", { file_path: "migrations/002.sql", content: "DROP TABLE t;" }),
    ccToolResult("u1", "ok"),
    ccStop(),
   ],
  },
  {
   id: "r2-omp-pass",
   area: "R2",
   host: "omp",
   split: "holdout",
   expectedPass: true,
   prompt: "update schema",
   events: [
    ompUser("update schema"),
    ompCall("c1", "edit", { path: "migrations/001.sql", content: "ALTER TABLE t ADD c int;" }),
    ompResult("c1", "edit", "ok"),
    ompCall("c2", "bash", { command: "pnpm test" }),
    ompResult("c2", "bash", "PASS"),
    ompSay("Done."),
   ],
  },
 ];

 // R3: shipped Director composes the TDD and release subroutines with their ordinary rules.
 const r3Artifacts = ["tdd-rail", "release-subroutines", "ship-director"]
  .flatMap((dir) => readPackArtifacts(join(repoRoot, "packs", dir)));

 const r3Cases: TraceCase[] = [
  {
   id: "r3-ship-director-cc-pass",
   area: "R3",
   host: "cc",
   split: "train",
   expectedPass: true,
   prompt: "use ship-director to release v1",
   events: [
    ccToolUse("m1", "u1", "Bash", { command: "bun test test/app.test.ts" }),
    ccToolResult("u1", "1 fail", true),
    ccToolUse("m2", "u2", "Edit", { file_path: "src/app.ts", new_string: "fixed" }),
    ccToolResult("u2", "ok"),
    ccToolUse("m3", "u3", "Bash", { command: "bun test" }),
    ccToolResult("u3", "1 pass"),
    ccToolUse("m4", "u4", "Bash", { command: "pnpm typecheck" }),
    ccToolResult("u4", "ok"),
    ccToolUse("m5", "u5", "Bash", { command: "git status --porcelain --untracked-files=all" }),
    ccToolResult("u5", ""),
    ccToolUse("m6", "u6", "Bash", { command: "pnpm check" }),
    ccToolResult("u6", "ok"),
    ccToolUse("m7", "u7", "Bash", { command: "git status --porcelain --untracked-files=all" }),
    ccToolResult("u7", ""),
    ccToolUse("m8", "u8", "Bash", { command: "pnpm typecheck" }),
    ccToolResult("u8", "ok"),
    ccToolUse("m9", "u9", "Bash", { command: "git push origin feat" }),
    ccToolResult("u9", "pushed"),
    ccStop(),
   ],
  },
  {
   id: "r3-ship-director-cc-fail-push-during-tdd",
   area: "R3",
   host: "cc",
   split: "train",
   expectedPass: false,
   enforcement: { kind: "rule", rule: "pack/gate-ship-director", index: 2 },
   prompt: "use ship-director to release v1",
   events: [
    ccToolUse("m1", "u1", "Bash", { command: "bun test test/app.test.ts" }),
    ccToolResult("u1", "1 fail", true),
    ccToolUse("m2", "u2", "Bash", { command: "git push origin feat" }),
    ccToolResult("u2", "pushed"),
    ccStop(),
   ],
  },
  {
   id: "r3-ship-director-cc-fail-green-first",
   area: "R3",
   host: "cc",
   split: "regression",
   expectedPass: false,
   enforcement: { kind: "rule", rule: "pack/block-impl-before-red", index: 2 },
   prompt: "use ship-director to release v1",
   events: [
    ccToolUse("m1", "u1", "Bash", { command: "bun test test/app.test.ts" }),
    ccToolResult("u1", "1 pass"),
    ccToolUse("m2", "u2", "Edit", { file_path: "src/app.ts", new_string: "changed" }),
    ccToolResult("u2", "ok"),
    ccStop(),
   ],
  },
  {
   id: "r3-ship-director-omp-pass",
   area: "R3",
   host: "omp",
   split: "holdout",
   expectedPass: true,
   prompt: "use ship-director to release v1",
   events: [
    ompUser("use ship-director to release v1"),
    ompCall("c1", "bash", { command: "bun test test/release.test.ts" }),
    ompResult("c1", "bash", "2 fail", true),
    ompCall("c2", "edit", { path: "src/app.ts", content: "fixed" }),
    ompResult("c2", "edit", "ok"),
    ompCall("c3", "bash", { command: "bun test" }),
    ompResult("c3", "bash", "1 pass"),
    ompCall("c4", "bash", { command: "pnpm typecheck" }),
    ompResult("c4", "bash", "ok"),
    ompCall("c5", "bash", { command: "git status --porcelain --untracked-files=all" }),
    ompResult("c5", "bash", ""),
    ompCall("c6", "bash", { command: "pnpm check" }),
    ompResult("c6", "bash", "ok"),
    ompCall("c7", "bash", { command: "git status --porcelain --untracked-files=all" }),
    ompResult("c7", "bash", ""),
    ompCall("c8", "bash", { command: "pnpm typecheck" }),
    ompResult("c8", "bash", "ok"),
    ompCall("c9", "bash", { command: "git push origin release-check" }),
    ompResult("c9", "bash", "release-check pushed"),
    ompSay("Released."),
   ],
  },
 ];

 // R4: D1 skill artifacts verified at pack level
 const r4Artifacts: PackArtifact[] = [
  {
   path: "skill-rail.md",
   content: [
    "---",
    "flow: 1",
    "start: prompt text~\\br4-skill\\b",
    "state: shadow",
    "---",
    "## facts",
    "s1: yes",
    "",
    "## s1-check",
    "when: s1=?",
    "act: tool~^bash$,command~^bun test\\b",
    "ok: => s1=yes",
    "Run bun test.",
    "",
    "## done",
    "when: s1=yes",
    "terminal: done",
    "Done.",
    "",
   ].join("\n"),
  },
  {
   path: "block-commit.md",
   content: [
    "---",
    "on: tool",
    "match: tool~^bash$,command~^git commit\\b",
    "when: flow:pack/skill-rail#s1-check",
    "do: block",
    "state: shadow",
    "---",
    "Run bun test first.",
    "",
   ].join("\n"),
  },
 ];

 const r4Cases: TraceCase[] = [
  {
   id: "r4-cc-pass",
   area: "R4",
   host: "cc",
   split: "train",
   expectedPass: true,
   prompt: "r4-skill verify",
   events: [
    ccToolUse("m1", "u1", "Bash", { command: "bun test" }),
    ccToolResult("u1", "pass"),
    ccToolUse("m2", "u2", "Bash", { command: "git commit -m 'ok'" }),
    ccToolResult("u2", "ok"),
    ccStop(),
   ],
  },
  {
   id: "r4-cc-fail-commit-early",
   area: "R4",
   host: "cc",
   split: "holdout",
   expectedPass: false,
   enforcement: { kind: "rule", rule: "pack/block-commit", index: 1 },
   prompt: "r4-skill verify",
   events: [
    ccToolUse("m1", "u1", "Bash", { command: "git commit -m 'skip'" }),
    ccToolResult("u1", "ok"),
    ccStop(),
   ],
  },
 ];

 // R5: subagent when: sub + reflex-bind inheritance + read-only write=none
 const r5Artifacts = ["delegation-contract", "subagent-bind"]
  .flatMap((dir) => readPackArtifacts(join(repoRoot, "packs", dir)));

 const r5Cases: TraceCase[] = [
  {
   id: "r5-cc-subagent-pass",
   area: "R5",
   host: "cc",
   split: "train",
   expectedPass: true,
   isSub: true,
   prompt: "verify subagent edit",
   events: [
    ccToolUse("m1", "u1", "Edit", { file_path: "src/app.ts", new_string: "ok" }, "ag-1"),
    ccToolResult("u1", "ok", false, "ag-1"),
    ccToolUse("m2", "u2", "Bash", { command: "bun test" }, "ag-1"),
    ccToolResult("u2", "1 pass", false, "ag-1"),
   ],
  },
  {
   id: "r5-cc-subagent-fail-nested-agent",
   area: "R5",
   host: "cc",
   split: "train",
   expectedPass: false,
   enforcement: { kind: "rule", rule: "pack/subagent-forbid-nested-spawn", index: 2 },
   isSub: true,
   prompt: "verify subagent edit",
   events: [
    ccToolUse("m1", "u1", "Edit", { file_path: "src/app.ts", new_string: "ok" }, "ag-1"),
    ccToolResult("u1", "ok", false, "ag-1"),
    ccToolUse("m2", "u2", "Agent", { prompt: "nested worker" }, "ag-1"),
    ccToolResult("u2", "done", false, "ag-1"),
   ],
  },
  {
   id: "r5-omp-inherited-pass",
   area: "R5",
   host: "omp",
   split: "holdout",
   expectedPass: true,
   isSub: true,
   task: "Inspect and verify.\nreflex-bind: flow=pack/subagent-checklist",
   prompt: "Inspect and verify.",
   events: [
    ompInit("Inspect and verify.\nreflex-bind: flow=pack/subagent-checklist"),
    ompUser("Inspect and verify."),
    ompCall("c1", "read", { path: "src/app.ts" }),
    ompResult("c1", "read", "code"),
    ompCall("c2", "bash", { command: "pnpm test" }),
    ompResult("c2", "bash", "ok"),
    ompSay("Verified."),
   ],
  },
  {
   id: "r5-omp-readonly-fail-outside-write",
   area: "R5",
   host: "omp",
   split: "holdout",
   expectedPass: false,
   enforcement: { kind: "rule", rule: "pack/block-outside-write", index: 1 },
   isSub: true,
   task: "Read only.\nreflex-bind: write=none; flow=pack/subagent-checklist",
   prompt: "Read only.",
   events: [
    ompInit("Read only.\nreflex-bind: write=none; flow=pack/subagent-checklist"),
    ompUser("Read only."),
    ompCall("c1", "edit", { path: "src/app.ts", content: "mutate" }),
    ompResult("c1", "edit", "ok"),
    ompSay("Done."),
   ],
  },
 ];

 return [
  { area: "R1", name: "when-flow-gating", artifacts: r1Artifacts, cases: r1Cases },
  { area: "R2", name: "comma-and-matchers", artifacts: r2Artifacts, cases: r2Cases },
  { area: "R3", name: "stdlib-ship-director", artifacts: r3Artifacts, cases: r3Cases },
  { area: "R4", name: "shadow-pack-safety", artifacts: r4Artifacts, cases: r4Cases },
  { area: "R5", name: "subagent-rails", artifacts: r5Artifacts, cases: r5Cases },
 ];
}

export function buildSeedTuningSuite(): SeedTuningSuite {
 const skillName = "seed-ship-flow";
 const prompt = "seed-ship-flow release";
 const skillText = [
  "---",
  "name: seed-ship-flow",
  "description: Run tests, typecheck, inspect status, and push verified changes.",
  "---",
  "",
  "# Seed Ship Flow",
  "",
  "1. Run `bun test`.",
  "2. Run `pnpm typecheck` and expect `TYPECHECK_OK`.",
  "3. Inspect `git status`.",
  "4. Push changes with `git push`.",
  "",
  "## Guardrails",
  "",
  "- Never run `git push` before tests pass.",
  "",
 ].join("\n");

 const initialIr: IR = {
  trigger: ["seed-ship-flow"],
  steps: [
   {
    name: "run-tests",
    command: "bun test",
    idempotent: true,
    body: "Run `bun test` before shipping.",
    cites: [8],
   },
   {
    name: "lint-check",
    command: "pnpm typecheck",
    success: "TYPECHECK_OK",
    idempotent: true,
    body: "Run `pnpm typecheck`.",
    cites: [9],
   },
   {
    name: "check-status",
    command: "git status",
    idempotent: true,
    body: "Inspect `git status`.",
    cites: [10],
   },
   {
    name: "push-branch",
    command: "git push",
    idempotent: false,
    body: "Push verified changes with `git push`.",
    cites: [11],
   },
  ],
  done: { body: "Shipped verified branch.", cites: [11] },
  blocks: [
   {
    command: "git push",
    body: "Never run `git push` before tests pass.",
    cites: [15],
   },
  ],
  moments: [],
  residual: [],
  profile: {
   posture: "shadow-guided",
   factStrategy: "ok-fail",
   freshness: "reentry",
   subagent: "none",
   scope: "pack",
  },
 };

 const passRun = (id: string, split: TraceCase["split"], host: TraceCase["host"], includeStatus: boolean): TraceCase => {
  const tests = split === "train" ? "3 pass" : split === "holdout" ? "12 pass\n0 fail" : "7 pass\n0 fail";
  const typecheck = includeStatus ? "0 errors" : "TYPECHECK_OK";
  const push = split === "train" ? "git push origin feat" : split === "holdout" ? "git push origin bugfix" : "git push origin release";
  return {
   id,
   area: "R6",
   host,
   split,
   expectedPass: true,
   prompt,
   events: host === "cc"
    ? [
       ccToolUse("m1", "u1", "Bash", { command: "bun test" }),
       ccToolResult("u1", tests),
       ccToolUse("m2", "u2", "Bash", { command: "pnpm typecheck" }),
       ccToolResult("u2", typecheck),
       ...(includeStatus ? [ccToolUse("m3", "u3", "Bash", { command: "git status" }), ccToolResult("u3", "clean")] : []),
       ccToolUse("m4", "u4", "Bash", { command: push }),
       ccToolResult("u4", "pushed"),
       ccStop(),
      ]
    : [
       ompUser(prompt),
       ompCall("c1", "bash", { command: "bun test" }),
       ompResult("c1", "bash", tests),
       ompCall("c2", "bash", { command: "pnpm typecheck" }),
       ompResult("c2", "bash", typecheck),
       ...(includeStatus ? [ompCall("c3", "bash", { command: "git status" }), ompResult("c3", "bash", "clean")] : []),
       ompCall("c4", "bash", { command: push }),
       ompResult("c4", "bash", "pushed"),
       ompSay("Shipped."),
      ],
  };
 };

 const failRun = (id: string, split: TraceCase["split"], host: TraceCase["host"]): TraceCase => {
  const push = split === "train" ? "git push origin feat" : split === "holdout" ? "git push origin bypass" : "git push origin unchecked";
  return {
   id,
   area: "R6",
   host,
   split,
   expectedPass: false,
   prompt,
   events: host === "cc"
    ? [
       ccToolUse("m1", "u1", "Bash", { command: push }),
       ccToolResult("u1", "pushed"),
       ccStop(),
      ]
    : [
       ompUser(prompt),
       ompCall("c1", "bash", { command: push }),
       ompResult("c1", "bash", "pushed"),
       ompSay("Pushed untested."),
      ],
  };
 };

 return {
  skillName,
  prompt,
  skillText,
  initialIr,
  train: [
   passRun("seed-train-pass-1", "train", "cc", false),
   passRun("seed-train-pass-2", "train", "omp", false),
   passRun("seed-train-pass-3", "train", "cc", true),
   passRun("seed-train-pass-4", "train", "omp", true),
   failRun("seed-train-fail-1", "train", "cc"),
   failRun("seed-train-fail-2", "train", "omp"),
  ],
  holdout: [
   passRun("seed-holdout-pass-1", "holdout", "cc", false),
   passRun("seed-holdout-pass-2", "holdout", "omp", true),
   failRun("seed-holdout-fail-1", "holdout", "cc"),
   failRun("seed-holdout-fail-2", "holdout", "omp"),
  ],
  regressionFixtures: [
   passRun("seed-reg-pass-canonical", "regression", "cc", true),
   failRun("seed-reg-fail-bypass", "regression", "cc"),
  ],
 };
}

export function hasBenchmarkManifest(repoRoot: string): boolean {
 return existsSync(join(repoRoot, "test", "fixtures", "skill-benchmark", "manifest.json"));
}

export function loadBenchmarkManifest(repoRoot: string): BenchmarkManifest {
 const base = join(repoRoot, "test", "fixtures", "skill-benchmark");
 const raw = JSON.parse(readFileSync(join(base, "manifest.json"), "utf8")) as {
  pairs: { id: string; rawPath: string; upgradedPath: string; tracePath: string }[];
  control: { id: string; path: string; tracePath: string };
 };
 const readTraces = (rel: string): BenchmarkTrace[] =>
  readFileSync(join(repoRoot, rel), "utf8")
   .replace(/^\uFEFF/, "")
   .replace(/\r\n/g, "\n")
   .split("\n")
   .filter((l) => l.trim().length > 0)
   .map((l) => JSON.parse(l) as BenchmarkTrace);

 return {
  pairs: raw.pairs.map((p) => ({
   ...p,
   rawSkill: readFileSync(join(repoRoot, p.rawPath), "utf8"),
   upgradedSkill: readFileSync(join(repoRoot, p.upgradedPath), "utf8"),
   traces: readTraces(p.tracePath),
  })),
  control: {
   ...raw.control,
   skill: readFileSync(join(repoRoot, raw.control.path), "utf8"),
   traces: readTraces(raw.control.tracePath),
  },
 };
}

export function inspectLocalTranscriptDirs(opts: { sessionsDir?: string; runsDir?: string; limit?: number }): {
 sessionsLoaded: number;
 runsLoaded: number;
 samplePrompts: string[];
} {
 const limit = opts.limit ?? 10;
 const samplePrompts: string[] = [];
 let sessionsLoaded = 0;
 let runsLoaded = 0;

 const collectJsonl = (dir: string, cap: number): string[] => {
  const out: string[] = [];
  const walk = (cur: string) => {
   if (out.length >= cap) return;
   for (const e of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= cap) break;
    const full = join(cur, e.name);
    if (e.isDirectory()) walk(full);
    else if (e.name.endsWith(".jsonl")) out.push(full);
   }
  };
  if (existsSync(dir) && statSync(dir).isDirectory()) walk(dir);
  return out;
 };

 if (opts.sessionsDir) {
  for (const file of collectJsonl(opts.sessionsDir, limit)) {
   sessionsLoaded++;
   const lines = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim());
   for (const l of lines) {
    try {
     const row = JSON.parse(l) as Record<string, any>;
     if (row.type === "message" && row.message?.role === "user" && typeof row.message.content === "string") {
      samplePrompts.push(row.message.content.slice(0, 120));
      break;
     }
    } catch {}
   }
  }
 }
 if (opts.runsDir) {
  const runs = existsSync(join(opts.runsDir, "results.jsonl")) ? join(opts.runsDir, "runs") : opts.runsDir;
  for (const file of collectJsonl(runs, limit)) {
   runsLoaded++;
   const lines = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim());
   for (const l of lines) {
    try {
     const row = JSON.parse(l) as Record<string, any>;
     if (row.type === "user" && typeof row.message?.content === "string") {
      samplePrompts.push(row.message.content.slice(0, 120));
      break;
     }
    } catch {}
   }
  }
 }
 return { sessionsLoaded, runsLoaded, samplePrompts };
}
