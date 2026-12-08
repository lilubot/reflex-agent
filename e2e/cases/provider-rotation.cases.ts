import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import {
  assert,
  assertContains,
  assertDeepEqual,
  assertDefined,
  assertEqual,
  assertMatches,
  assertNotContains,
} from "../lib/assert.ts";
import {
  createCCDriver,
  type OmpBranchEntry,
  type OmpDriverOptions,
  startOmpDriver,
} from "../lib/host-drivers.ts";
import { runBunScript, runNodeBundle } from "../lib/process.ts";
import { sha256, trustHashes } from "../lib/sandbox.ts";
import type { E2ECase, E2ESandboxInterface } from "../lib/types.ts";

const MAX_LOG_BYTES = 16 * 1024 * 1024;
const ONE_GIB_IN_CHARS_CHUNK = 100_000;

type SignalShape = {
  event: string;
  fields: Record<string, string | undefined>;
  paths?: readonly string[];
};

type ProviderCtxShape = {
  cwd: string;
  projectRoot?: string;
  sessionId: string;
  controlSessionId: string;
  isSub: boolean;
  paused: boolean;
  isCurrent(): boolean;
  errorKnown?: boolean;
  toolInput?: Record<string, unknown>;
  command?: string;
  stdout?: string;
  commandCwd?: string;
  persist?(customType: string, data?: unknown): void;
};

type RuleShape = {
  id: string;
  path: string;
  scope: string;
  on: string;
  do: string;
  state: string;
  body: string;
  hash: string;
};

type FlowShape = {
  id: string;
  scope: string;
  path: string;
  hash: string;
};

type FlowRunSnapshotShape = {
  hash: string;
  active: boolean;
  gen?: string;
  facts: Record<string, { v: string; ts: number; calls: number }>;
  injected?: string;
  stuck: number;
  blocks?: number;
  claim?: string;
  ext?: Record<string, unknown>;
  [key: string]: unknown;
};

type ExternalFlowObservationShape = {
  active?: boolean;
  facts?: Record<string, string>;
  replaceFacts?: boolean;
  injected?: string;
  released?: boolean;
  externalOwned?: boolean;
  ext?: unknown;
};

type HostProviderShape = {
  readonly id: string;
  getClaim?(ctx: ProviderCtxShape): { thread: string; task?: string } | undefined;
  exemptTool?(rule: RuleShape, signal: SignalShape, ctx?: ProviderCtxShape): boolean;
  beforeBlock?(rule: RuleShape, signal: SignalShape, ctx: ProviderCtxShape): Promise<boolean>;
  enrichRefusal?(rule: RuleShape, signal: SignalShape, ctx: ProviderCtxShape): Promise<string | undefined>;
  observeExternalFlow?(
    flow: FlowShape,
    run: FlowRunSnapshotShape | undefined,
    ctx: ProviderCtxShape,
  ): Promise<ExternalFlowObservationShape | undefined>;
  onSignal?(signal: SignalShape, rawEvent: unknown, ctx: ProviderCtxShape): void;
  onRestore?(entries: readonly OmpBranchEntry[], ctx: ProviderCtxShape): void;
  onReset?(ctx: ProviderCtxShape): void;
};

function computeProjectKey(repoPath: string): string {
  const target = repoPath
    .trim()
    .toLowerCase()
    .replace(/\.git$/, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  return sha256(target).slice(0, 12);
}

function discoverLogSegments(home: string, projKey: string): {
  logDir: string;
  activePath: string;
  archives: string[];
  allFiles: string[];
} {
  const logDir = join(home, "log");
  const activeName = `${projKey}.jsonl`;
  const activePath = join(logDir, activeName);
  if (!existsSync(logDir)) {
    return { logDir, activePath, archives: [], allFiles: [] };
  }
  const entries = readdirSync(logDir)
    .filter((f) => !f.startsWith("."))
    .sort();
  const archives = entries
    .filter((f) => f !== activeName && f.includes(projKey))
    .map((f) => join(logDir, f));
  const allFiles = [
    ...archives,
    ...(existsSync(activePath) ? [activePath] : []),
  ];
  return { logDir, activePath, archives, allFiles };
}

function readAllJsonlRows(files: readonly string[]): {
  rows: Record<string, unknown>[];
  invalidLines: { file: string; line: number; raw: string }[];
} {
  const rows: Record<string, unknown>[] = [];
  const invalidLines: { file: string; line: number; raw: string }[] = [];
  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    const lines = raw.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        rows.push(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        invalidLines.push({ file, line: idx + 1, raw: line });
      }
    });
  }
  return { rows, invalidLines };
}

function preseedLogToExactBytes(
  logPath: string,
  targetBytes: number,
  opts: {
    prefixRows?: readonly Record<string, unknown>[];
    crlf?: boolean;
    trailingPartial?: string;
    ts?: number;
  } = {},
): void {
  const eol = opts.crlf ? "\r\n" : "\n";
  const ts = opts.ts ?? Date.parse("2026-10-01T01:00:00.000Z");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (const row of opts.prefixRows ?? []) {
    const buf = Buffer.from(`${JSON.stringify(row)}${eol}`, "utf8");
    chunks.push(buf);
    bytes += buf.length;
  }
  const trailingBuf = opts.trailingPartial ? Buffer.from(opts.trailingPartial, "utf8") : Buffer.alloc(0);
  const effectiveTarget = targetBytes - trailingBuf.length;
  assert(bytes <= effectiveTarget, `prefixRows (${bytes}B) exceed targetBytes (${effectiveTarget}B)`);

  const sampleShell = `${JSON.stringify({ ts, kind: "prompt", text: "" })}${eol}`;
  const shellLen = Buffer.byteLength(sampleShell, "utf8");

  while (bytes + shellLen + ONE_GIB_IN_CHARS_CHUNK + 64 < effectiveTarget) {
    const pad = "p".repeat(ONE_GIB_IN_CHARS_CHUNK);
    const line = Buffer.from(`${JSON.stringify({ ts, kind: "prompt", text: pad })}${eol}`, "utf8");
    chunks.push(line);
    bytes += line.length;
  }

  let remaining = effectiveTarget - bytes;
  if (remaining > 0) {
    // If remaining is smaller than two minimum lines, emit one exact-fit line (or two if needed).
    if (remaining < shellLen) {
      // Remove previous chunk and split across two lines.
      const prev = chunks.pop();
      assertDefined(prev, "expected prior padding chunk to adjust exact byte length");
      bytes -= prev.length;
      remaining = effectiveTarget - bytes;
    }
    if (remaining > shellLen + ONE_GIB_IN_CHARS_CHUNK + 16) {
      const half = Math.floor((remaining - shellLen) / 2);
      const line1 = Buffer.from(`${JSON.stringify({ ts, kind: "prompt", text: "a".repeat(half) })}${eol}`, "utf8");
      chunks.push(line1);
      bytes += line1.length;
      remaining = effectiveTarget - bytes;
    }
    const padLen = remaining - shellLen;
    assert(padLen >= 0, `cannot pad exact byte count: remaining=${remaining}, shellLen=${shellLen}`);
    const lastLine = Buffer.from(
      `${JSON.stringify({ ts, kind: "prompt", text: "z".repeat(padLen) })}${eol}`,
      "utf8",
    );
    chunks.push(lastLine);
    bytes += lastLine.length;
  }
  if (trailingBuf.length > 0) {
    chunks.push(trailingBuf);
    bytes += trailingBuf.length;
  }
  assertEqual(bytes, targetBytes, "preseeded log byte length");
  mkdirSync(join(logPath, ".."), { recursive: true });
  writeFileSync(logPath, Buffer.concat(chunks));
}

function parseFrontmatterField(raw: string, key: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!match) return undefined;
  const lineRe = new RegExp(`^${key}:\\s*(.+)$`, "m");
  return lineRe.exec(match[1]!)?.[1]?.trim();
}

function ruleIdentityDigestFromFile(filePath: string): {
  on: string;
  field: string;
  source: string;
  body: string;
  identity: string;
  hash: string;
} {
  const raw = readFileSync(filePath, "utf8");
  const hash = sha256(raw);
  const on = parseFrontmatterField(raw, "on") ?? "";
  const rawMatch = parseFrontmatterField(raw, "match") ?? "";
  const defaultFields: Record<string, string> = { prompt: "text", tool: "command", result: "text", stop: "text" };
  const fieldMatch = /^([a-z_]+)~([\s\S]+)$/.exec(rawMatch);
  const field = fieldMatch ? fieldMatch[1]! : (defaultFields[on] ?? "text");
  const source = fieldMatch ? fieldMatch[2]! : rawMatch;

  const afterFence = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const body = afterFence
    .replace(/\r?\n<!--\s*reflex:\s*learned\b[^>]*-->\s*$/, "")
    .trim();
  const identity = sha256(JSON.stringify([on, field, source, body])).slice(0, 16);
  return { on, field, source, body, identity, hash };
}

function pickHoldoutAndTreatedSessions(hashes: readonly string[], holdout = 0.2): {
  holdoutSession: string;
  treatedSession: string;
} {
  const ratio = (session: string, hash: string): number =>
    parseInt(sha256(`${session}\u0000${hash}`).slice(0, 8), 16) / 0x1_0000_0000;

  let holdoutSession: string | undefined;
  let treatedSession: string | undefined;
  for (let i = 0; i < 4000 && (!holdoutSession || !treatedSession); i++) {
    const candidate = `rot-arm-${i}`;
    if (!holdoutSession && hashes.every((h) => ratio(candidate, h) < holdout)) {
      holdoutSession = candidate;
    }
    if (!treatedSession && hashes.every((h) => ratio(candidate, h) >= holdout)) {
      treatedSession = candidate;
    }
  }
  assertDefined(holdoutSession, "holdout session id");
  assertDefined(treatedSession, "treated session id");
  return { holdoutSession, treatedSession };
}

async function runFailAndFixEpisode(
  sb: E2ESandboxInterface,
  sessionId: string,
  opts: {
    failCmd: string;
    errorText: string;
    fixCmd: string;
    fixOutput?: string;
    extraCmd?: string;
    extraOutput?: string;
    extraError?: boolean;
    now?: () => number;
  },
): Promise<void> {
  let serial = 0;
  const omp = await startOmpDriver({
    cwd: sb.repo,
    sandbox: sb,
    newWriterId: () => sessionId,
    ...(opts.now ? { now: opts.now } : {}),
  });
  const call1 = `c-${sessionId}-${++serial}`;
  await omp.toolCall("bash", { command: opts.failCmd }, call1);
  await omp.toolResult("bash", { command: opts.failCmd }, opts.errorText, {
    toolCallId: call1,
    isError: true,
  });

  const call2 = `c-${sessionId}-${++serial}`;
  await omp.toolCall("bash", { command: opts.failCmd }, call2);
  await omp.toolResult("bash", { command: opts.failCmd }, opts.errorText.replace("1", "2"), {
    toolCallId: call2,
    isError: true,
  });

  if (opts.fixCmd) {
    const call3 = `c-${sessionId}-${++serial}`;
    await omp.toolCall("bash", { command: opts.fixCmd }, call3);
    await omp.toolResult("bash", { command: opts.fixCmd }, opts.fixOutput ?? "ok", {
      toolCallId: call3,
      isError: false,
    });
  }
  if (opts.extraCmd) {
    const call4 = `c-${sessionId}-${++serial}`;
    await omp.toolCall("bash", { command: opts.extraCmd }, call4);
    await omp.toolResult("bash", { command: opts.extraCmd }, opts.extraOutput ?? "ok", {
      toolCallId: call4,
      isError: opts.extraError === true,
    });
  }
  await omp.shutdown();
}

function listLearnedFiles(sb: E2ESandboxInterface, projKey: string): string[] {
  const dir = join(sb.home, "learned", projKey);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => join(dir, f));
}

function countTombstoneIdentity(doc: unknown, targetId: string): number {
  const unwrap = (node: unknown): unknown => {
    if (node !== null && typeof node === "object" && !Array.isArray(node)) {
      const rec = node as Record<string, unknown>;
      for (const containerKey of ["tombstones", "identities", "entries", "items", "records"]) {
        const inner = rec[containerKey];
        if (inner !== null && typeof inner === "object") {
          return inner;
        }
      }
    }
    return node;
  };

  const collection = unwrap(doc);
  if (Array.isArray(collection)) {
    let count = 0;
    for (const item of collection) {
      if (typeof item === "string") {
        if (item === targetId) count++;
      } else if (item !== null && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (
          rec.identity === targetId ||
          rec.id === targetId ||
          Object.values(rec).some((v) => v === targetId)
        ) {
          count++;
        }
      }
    }
    return count;
  }

  if (collection !== null && typeof collection === "object") {
    let count = 0;
    for (const [k, v] of Object.entries(collection as Record<string, unknown>)) {
      if (k === targetId) {
        count++;
        continue;
      }
      if (v === targetId) {
        count++;
      } else if (v !== null && typeof v === "object") {
        const rec = v as Record<string, unknown>;
        if (
          rec.identity === targetId ||
          rec.id === targetId ||
          Object.values(rec).some((val) => val === targetId)
        ) {
          count++;
        }
      }
    }
    return count;
  }

  return 0;
}

async function createPromoteAndPrepareOutcome(
  sb: E2ESandboxInterface,
  opts: {
    prefix: string;
    failCmd: string;
    errorPrefix: string;
    fixCmd: string;
  },
): Promise<{
  projKey: string;
  targetFile: string;
  learnedMeta: ReturnType<typeof ruleIdentityDigestFromFile>;
}> {
  const projKey = computeProjectKey(sb.repo);
  sb.writeConfig({
    autonomy: "auto",
    learnedWrites: "auto",
    promoteAfter: 2,
    outcomeMinSamples: 2,
    holdout: 0.2,
  });

  // 1. Two sessions to learn the shadow rule.
  await runFailAndFixEpisode(sb, `${opts.prefix}-learn-1`, {
    failCmd: opts.failCmd,
    errorText: `${opts.errorPrefix} (code 1)`,
    fixCmd: opts.fixCmd,
  });
  await runFailAndFixEpisode(sb, `${opts.prefix}-learn-2`, {
    failCmd: opts.failCmd,
    errorText: `${opts.errorPrefix} (code 2)`,
    fixCmd: opts.fixCmd,
  });

  const learner = await startOmpDriver({
    cwd: sb.repo,
    sandbox: sb,
    newWriterId: () => `${opts.prefix}-learner`,
  });
  await learner.command("learn");
  await learner.shutdown();

  const createdFiles = listLearnedFiles(sb, projKey);
  assert(createdFiles.length >= 1, "expected at least 1 learned rule file after learn");
  // Pick the on:result rule matching opts.errorPrefix (or any on:result rule, or first learned rule).
  const targetFile =
    createdFiles.find((f) => {
      const raw = readFileSync(f, "utf8");
      return (
        parseFrontmatterField(raw, "on") === "result" &&
        raw.toLowerCase().includes(opts.errorPrefix.toLowerCase())
      );
    }) ??
    createdFiles.find((f) => parseFrontmatterField(readFileSync(f, "utf8"), "on") === "result") ??
    createdFiles[0]!;
  const shadowMeta = ruleIdentityDigestFromFile(targetFile);

  // 2. Two sessions firing shadow rule to trigger promotion to active.
  for (const sId of [`${opts.prefix}-prom-1`, `${opts.prefix}-prom-2`]) {
    const omp = await startOmpDriver({
      cwd: sb.repo,
      sandbox: sb,
      newWriterId: () => sId,
    });
    const cid = `cp-${sId}`;
    await omp.toolCall("bash", { command: opts.failCmd }, cid);
    await omp.toolResult("bash", { command: opts.failCmd }, `${opts.errorPrefix} (code 9)`, {
      toolCallId: cid,
      isError: true,
    });
    await omp.shutdown();
  }

  const promoter = await startOmpDriver({
    cwd: sb.repo,
    sandbox: sb,
    newWriterId: () => `${opts.prefix}-promoter`,
  });
  await promoter.command("learn");
  await promoter.shutdown();

  const activeRaw = readFileSync(targetFile, "utf8");
  assertContains(activeRaw, "state: active", "learned rule must promote to active");
  const activeMeta = ruleIdentityDigestFromFile(targetFile);
  assertEqual(activeMeta.identity, shadowMeta.identity, "identity digest stays constant across promotion");

  // 3. Generate 2 treated (fail to follow/recover) + 2 control (recover without hint) episodes.
  const { holdoutSession, treatedSession } = pickHoldoutAndTreatedSessions([activeMeta.hash], 0.2);

  for (let i = 0; i < 2; i++) {
    const tSess = `${treatedSession}-t${i}`;
    // Find deterministic treated session id matching hash
    let chosenT = tSess;
    for (let k = 0; k < 500; k++) {
      const cand = `${opts.prefix}-treat-${i}-${k}`;
      const r = parseInt(sha256(`${cand}\u0000${activeMeta.hash}`).slice(0, 8), 16) / 0x1_0000_0000;
      if (r >= 0.2) {
        chosenT = cand;
        break;
      }
    }
    const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, newWriterId: () => chosenT });
    await omp.toolCall("bash", { command: opts.failCmd }, `t-fail-${i}`);
    await omp.toolResult("bash", { command: opts.failCmd }, `${opts.errorPrefix} (code 10)`, {
      toolCallId: `t-fail-${i}`,
      isError: true,
    });
    // Follow the suggested remedy command and have it fail, plus fail retry on failCmd.
    await omp.toolCall("bash", { command: opts.fixCmd }, `t-fix-${i}`);
    await omp.toolResult("bash", { command: opts.fixCmd }, "Error: suggested fix failed", {
      toolCallId: `t-fix-${i}`,
      isError: true,
    });
    await omp.shutdown();
  }

  for (let i = 0; i < 2; i++) {
    let chosenC = `${holdoutSession}-c${i}`;
    for (let k = 0; k < 2000; k++) {
      const cand = `${opts.prefix}-ctrl-${i}-${k}`;
      const r = parseInt(sha256(`${cand}\u0000${activeMeta.hash}`).slice(0, 8), 16) / 0x1_0000_0000;
      if (r < 0.2) {
        chosenC = cand;
        break;
      }
    }
    const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, newWriterId: () => chosenC });
    await omp.toolCall("bash", { command: opts.failCmd }, `c-fail-${i}`);
    await omp.toolResult("bash", { command: opts.failCmd }, `${opts.errorPrefix} (code 11)`, {
      toolCallId: `c-fail-${i}`,
      isError: true,
    });
    // Control recovers without recurrence: retry succeeds + 5 unrelated passing calls.
    await omp.toolCall("bash", { command: opts.failCmd }, `c-rec-${i}`);
    await omp.toolResult("bash", { command: opts.failCmd }, "recovered ok", {
      toolCallId: `c-rec-${i}`,
      isError: false,
    });
    for (let j = 0; j < 5; j++) {
      await omp.toolCall("bash", { command: "pytest -q" }, `c-ok-${i}-${j}`);
      await omp.toolResult("bash", { command: "pytest -q" }, "1 passed", {
        toolCallId: `c-ok-${i}-${j}`,
        isError: false,
      });
    }
    await omp.shutdown();
  }

  return { projKey, targetFile, learnedMeta: activeMeta };
}

async function createPromoteAndRetireRule(
  sb: E2ESandboxInterface,
  opts: {
    prefix: string;
    failCmd: string;
    errorPrefix: string;
    fixCmd: string;
  },
): Promise<{
  projKey: string;
  retiredIdentity: string;
  learnedMeta: ReturnType<typeof ruleIdentityDigestFromFile>;
}> {
  const { projKey, targetFile, learnedMeta } = await createPromoteAndPrepareOutcome(sb, opts);

  // 4. Retire via /reflex review (selects delete proposal).
  const reviewer = await startOmpDriver({
    cwd: sb.repo,
    sandbox: sb,
    hasUI: true,
    newWriterId: () => `${opts.prefix}-reviewer`,
    select: (_title, options) => options.find((o) => /^\d+\.\s+delete\b/.test(o)) ?? "done",
  });
  await reviewer.command("review");
  await reviewer.shutdown();

  assert(!existsSync(targetFile), `expected retired rule ${targetFile} to be deleted`);
  return { projKey, retiredIdentity: learnedMeta.identity, learnedMeta };
}

export const CASES: E2ECase[] = [
  // =========================================================================
  // F-HOST-PROVIDER — TIER 1 (5 Cases)
  // =========================================================================
  {
    id: "E2E-PROV-T1-01",
    tier: 1,
    area: 2,
    features: ["F-HOST-PROVIDER"],
    wave: "v0.2-target",
    name: "createReflexExtension({ providers }) registers getClaim, onSignal, onRestore, and onReset",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "keyed.md",
          [
            "---",
            "flow: 1",
            "start: tool command~^work\\b",
            "key: thread",
            "---",
            "## facts",
            "done: yes",
            "",
            "## work",
            "when: done=?",
            "act: command~^work\\b",
            "ok: text~^ok$ => done=yes",
            "Run work.",
            "",
            "## finished",
            "when: done=yes",
            "terminal: done",
            "Work finished.",
          ].join("\n"),
        );

        let claim: { thread: string; task?: string } | undefined;
        const onSignalEvents: string[] = [];
        let restoredCount = 0;
        let resetCount = 0;

        const mockProvider: HostProviderShape = {
          id: "prov-t1-01",
          getClaim: () => claim,
          onSignal(signal, _rawEvent, pCtx) {
            onSignalEvents.push(signal.event);
            if (signal.event === "result") {
              const txt = signal.fields.text ?? "";
              if (txt === "CLAIM_A") claim = { thread: "thr_aaaa1111" };
              else if (txt === "CLAIM_B") claim = { thread: "thr_bbbb2222" };
              else if (txt === "CLEAR") claim = undefined;
              else if (txt.includes("MARK_ATTACH")) {
                pCtx.persist?.("test.attached", { attached: true });
              }
            }
          },
          onRestore() {
            restoredCount++;
          },
          onReset() {
            resetCount++;
            claim = undefined;
          },
        };

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "prov-t1-01-s1",
          providers: [mockProvider],
        });

        await omp.prompt("hello");
        assertDeepEqual(onSignalEvents, ["prompt"]);

        const c1 = await omp.toolCall("bash", { command: "work start" }, "c1");
        assertEqual(c1.result, undefined);
        assertDeepEqual(onSignalEvents, ["prompt", "tool"]);

        const r1 = await omp.toolResult("bash", { command: "work start" }, "no claim yet", { toolCallId: "c1" });
        assertEqual(r1, undefined);
        assertDeepEqual(onSignalEvents, ["prompt", "tool", "result"]);
        const flowLogs = sb.readLogsOfKind("flow");
        assert(flowLogs.some((r) => r.event === "reject" && r.reason === "no confirmed claim"));

        await omp.toolCall("bash", { command: "work start" }, "c2");
        const r2 = await omp.toolResult("bash", { command: "work start" }, "CLAIM_A", { toolCallId: "c2" });
        assertDefined(r2);
        assert("additionalContext" in r2 && typeof r2.additionalContext === "string");
        assertContains(r2.additionalContext, 'step "work"');
        assert(
          omp.entries().some(
            (e) =>
              e.customType === "dev.reflex.flow" &&
              typeof e.data === "object" &&
              e.data !== null &&
              (e.data as { run?: { claim?: string } }).run?.claim === "thr_aaaa1111",
          ),
          "expected flow entry with claim thr_aaaa1111",
        );

        await omp.toolCall("bash", { command: "work start" }, "c2b");
        await omp.toolResult("bash", { command: "work start" }, "MARK_ATTACH", { toolCallId: "c2b" });
        assert(
          omp.entries().some((e) => e.customType === "test.attached"),
          "expected ctx.persist to append test.attached",
        );

        await omp.toolCall("bash", { command: "work start" }, "c3");
        const r3 = await omp.toolResult("bash", { command: "work start" }, "CLAIM_B", { toolCallId: "c3" });
        assertDefined(r3);
        assert("additionalContext" in r3 && typeof r3.additionalContext === "string");
        assertContains(r3.additionalContext, 'step "work"');

        await omp.toolCall("bash", { command: "work start" }, "c4");
        const r4 = await omp.toolResult("bash", { command: "work start" }, "ok", { toolCallId: "c4" });
        assertDefined(r4);
        assert("additionalContext" in r4 && typeof r4.additionalContext === "string");
        assertContains(r4.additionalContext, 'step "finished"');

        await omp.toolCall("bash", { command: "work start" }, "c5");
        const r5 = await omp.toolResult("bash", { command: "work start" }, "CLAIM_A", { toolCallId: "c5" });
        assertEqual(r5, undefined);

        const stopRes = await omp.stop("done?");
        assertDefined(stopRes);
        assert("decision" in stopRes && stopRes.decision === "block");
        assertContains(stopRes.reason, "user/keyed#work");
        assertDeepEqual(onSignalEvents, ["prompt", "tool", "result", "tool", "result", "tool", "result", "tool", "result", "tool", "result", "tool", "result", "stop"]);

        const restoresBeforeBranch = restoredCount;
        const resetsBeforeBranch = resetCount;
        await omp.branchSession(omp.entries());
        assertEqual(restoredCount, restoresBeforeBranch + 1, "onRestore must run on branchSession");
        assertEqual(resetCount, resetsBeforeBranch, "onReset must not run on branchSession");

        await omp.switchSession("prov-t1-01-s2");
        assertEqual(restoredCount, restoresBeforeBranch + 2, "onRestore must run on switchSession");
        assertEqual(resetCount, resetsBeforeBranch + 1, "onReset must run on switchSession");
        assertEqual(claim, undefined, "onReset cleared provider claim");
      });
    },
  },

  {
    id: "E2E-PROV-T1-02",
    tier: 1,
    area: 2,
    features: ["F-HOST-PROVIDER"],
    wave: "v0.2-target",
    name: "exemptTool() sync exemption prevents block/ask without spending once: session or logging fired",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "r-block.md",
          [
            "---",
            "on: tool",
            "match: command~^deploy",
            "do: block",
            "once: session",
            "---",
            "Confirm before deploying.",
          ].join("\n"),
        );
        sb.writeUserFile(
          "r-ask.md",
          [
            "---",
            "on: tool",
            "match: command~^askop",
            "do: ask",
            "once: session",
            "---",
            "Confirm askop.",
          ].join("\n"),
        );

        const provider: HostProviderShape = {
          id: "prov-exempt",
          exemptTool(_rule, signal) {
            return (signal.fields.command ?? "").includes("--dry-run");
          },
        };

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          providers: [provider],
          confirm: async () => false,
        });

        const dryBlock = await omp.toolCall("bash", { command: "deploy --dry-run" });
        assertEqual(dryBlock.result, undefined, "exempted block call must pass");

        const dryAsk = await omp.toolCall("bash", { command: "askop --dry-run" });
        assertEqual(dryAsk.result, undefined, "exempted ask call must pass");

        assertEqual(
          omp.entries().filter((e) => e.customType === "dev.reflex.spent").length,
          0,
          "exempted calls must not spend once: session",
        );
        assertEqual(sb.readLogsOfKind("fired").length, 0, "exempted calls must not log fired rows");

        const prod = await omp.toolCall("bash", { command: "deploy prod" });
        assertDefined(prod.result);
        assert("block" in prod.result && prod.result.block === true);
        assertContains(prod.result.reason, "— reflex user/r-block");
        assertEqual(
          omp.entries().filter((e) => e.customType === "dev.reflex.spent").length,
          1,
          "non-exempt block must spend once: session",
        );
        const fired = sb.readLogsOfKind("fired");
        assertEqual(fired.length, 1);
        assertEqual(fired[0]!.delivered, true);
      });
    },
  },

  {
    id: "E2E-PROV-T1-03",
    tier: 1,
    area: 2,
    features: ["F-HOST-PROVIDER"],
    wave: "v0.2-target",
    name: "beforeBlock() is lazy (active block only) and allows or blocks per boolean return",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "r-block.md",
          [
            "---",
            "on: tool",
            "match: command~^danger",
            "do: block",
            "once: session",
            "---",
            "Danger blocked.",
          ].join("\n"),
        );
        sb.writeUserFile(
          "r-shadow.md",
          [
            "---",
            "on: tool",
            "match: command~^shadowcmd",
            "do: block",
            "state: shadow",
            "once: session",
            "---",
            "Shadow danger.",
          ].join("\n"),
        );
        sb.writeUserFile(
          "r-inject.md",
          [
            "---",
            "on: tool",
            "match: command~^injectcmd",
            "do: inject",
            "---",
            "Hint here.",
          ].join("\n"),
        );
        sb.writeUserFile(
          "r-ask.md",
          [
            "---",
            "on: tool",
            "match: command~^askcmd",
            "do: ask",
            "---",
            "Ask first.",
          ].join("\n"),
        );

        let beforeBlockCalls = 0;
        const script = [true, false];
        const provider: HostProviderShape = {
          id: "prov-before-block",
          async beforeBlock(_rule, _signal, pCtx) {
            const allow = script[beforeBlockCalls] ?? false;
            beforeBlockCalls++;
            if (allow) pCtx.persist?.("test.confirmed", { ok: true });
            return allow;
          },
        };

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          providers: [provider],
          confirm: async () => false,
        });

        await omp.toolCall("bash", { command: "ls -la" });
        assertEqual(beforeBlockCalls, 0, "non-matching call must not invoke beforeBlock");

        await omp.toolCall("bash", { command: "shadowcmd" });
        assertEqual(beforeBlockCalls, 0, "shadow block must not invoke beforeBlock");

        const inj = await omp.toolCall("bash", { command: "injectcmd" });
        assert(inj.result && "additionalContext" in inj.result);
        assertEqual(beforeBlockCalls, 0, "inject rule must not invoke beforeBlock");

        const askRes = await omp.toolCall("bash", { command: "askcmd" });
        assert(askRes.result && "block" in askRes.result && askRes.result.block === true);
        assertEqual(beforeBlockCalls, 0, "ask rule must not invoke beforeBlock");

        await omp.command("pause");
        const pausedRes = await omp.toolCall("bash", { command: "danger now" });
        assertEqual(pausedRes.result, undefined);
        assertEqual(beforeBlockCalls, 0, "paused session must not invoke beforeBlock");
        await omp.command("resume");

        const allowed = await omp.toolCall("bash", { command: "danger now" });
        assertEqual(allowed.result, undefined, "beforeBlock returning true must allow call");
        assertEqual(beforeBlockCalls, 1);
        assertEqual(omp.entries().filter((e) => e.customType === "dev.reflex.spent").length, 0);
        assert(omp.entries().some((e) => e.customType === "test.confirmed"));

        const blocked = await omp.toolCall("bash", { command: "danger again" });
        assertDefined(blocked.result);
        assert("block" in blocked.result && blocked.result.block === true);
        assertContains(blocked.result.reason, "Danger blocked.");
        assertEqual(beforeBlockCalls, 2);
        assertEqual(omp.entries().filter((e) => e.customType === "dev.reflex.spent").length, 1);
      });
    },
  },

  {
    id: "E2E-PROV-T1-04",
    tier: 1,
    area: 2,
    features: ["F-HOST-PROVIDER"],
    wave: "v0.2-target",
    name: "enrichRefusal() appends suffix before provenance line only on blocking calls",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "r-enrich.md",
          [
            "---",
            "on: tool",
            "match: command~^e1",
            "do: block",
            "---",
            "Base refusal 1.",
          ].join("\n"),
        );
        sb.writeUserFile(
          "r-pass.md",
          [
            "---",
            "on: tool",
            "match: command~^passcmd",
            "do: inject",
            "---",
            "Inject hint.",
          ].join("\n"),
        );

        let enrichCalls = 0;
        const responses: (string | undefined)[] = ["\nExtra hint: thr_123", "", undefined];
        const provider: HostProviderShape = {
          id: "prov-enrich",
          async enrichRefusal() {
            const val = responses[enrichCalls];
            enrichCalls++;
            return val;
          },
        };

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          providers: [provider],
        });

        const passRes = await omp.toolCall("bash", { command: "passcmd" });
        assert(passRes.result && "additionalContext" in passRes.result);
        assertEqual(enrichCalls, 0, "enrichRefusal must not be called on non-blocking call");

        const first = await omp.toolCall("bash", { command: "e1 a" });
        assert(first.result && "block" in first.result && first.result.block === true);
        assertEqual(enrichCalls, 1);
        assertEqual(
          first.result.reason,
          "Base refusal 1.\n\nExtra hint: thr_123\n— reflex user/r-enrich",
        );

        const second = await omp.toolCall("bash", { command: "e1 b" });
        assert(second.result && "block" in second.result && second.result.block === true);
        assertEqual(enrichCalls, 2);
        assertEqual(second.result.reason, "Base refusal 1.\n— reflex user/r-enrich");

        const third = await omp.toolCall("bash", { command: "e1 c" });
        assert(third.result && "block" in third.result && third.result.block === true);
        assertEqual(enrichCalls, 3);
        assertEqual(third.result.reason, "Base refusal 1.\n— reflex user/r-enrich");
      });
    },
  },

  {
    id: "E2E-PROV-T1-05",
    tier: 1,
    area: 2,
    features: ["F-HOST-PROVIDER"],
    wave: "v0.2-target",
    name: "observeExternalFlow() + FlowRunSnapshot.ext roundtrip + config.sessionBoundPatterns filtering",
    async run(ctx) {
      // Part A: observeExternalFlow + FlowRunSnapshot.ext roundtrip
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "ext-watch.md",
          [
            "---",
            "flow: 1",
            "start: result text~(?!)",
            "---",
            "## facts",
            "started: yes",
            "finished: yes",
            "",
            "## done",
            "when: finished=yes",
            "terminal: done",
            "External flow done.",
            "",
            "## working",
            "when: started=yes",
            "act: command~^ext-producer$",
            "ok: text~^done$ => finished=yes",
            "External flow working.",
            "",
            "## init",
            "when: started=?",
            "act: command~^ext-init$",
            "ok: text~^ok$ => started=yes",
            "External flow init.",
          ].join("\n"),
        );

        let nextObs: ExternalFlowObservationShape | undefined;
        const observedRuns: (FlowRunSnapshotShape | undefined)[] = [];

        const provider: HostProviderShape = {
          id: "ext-prov",
          async observeExternalFlow(_flow, run) {
            observedRuns.push(run);
            return nextObs;
          },
        };

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          providers: [provider],
        });

        assertEqual(await omp.stop("idle"), undefined);

        nextObs = {
          active: true,
          facts: { started: "yes", undeclared: "bad" },
          replaceFacts: true,
          released: false,
          externalOwned: true,
          ext: { marker: "m1" },
        };
        await omp.toolCall("bash", { command: "ext-helper" }, "c1");
        const r1 = await omp.toolResult("bash", { command: "ext-helper" }, "ok", { toolCallId: "c1" });
        assert(r1 && "additionalContext" in r1 && r1.additionalContext.includes('step "working"'));

        const latestFlow = [...omp.entries()]
          .reverse()
          .find((e) => e.customType === "dev.reflex.flow")?.data as
          | { run?: FlowRunSnapshotShape }
          | undefined;
        assertDefined(latestFlow?.run);
        assertEqual(latestFlow.run.facts.undeclared, undefined, "undeclared facts must be dropped");
        assertDeepEqual(latestFlow.run.ext, {
          "ext-prov": { marker: "m1" },
          _reflex: { externalOwned: true },
        });

        // externalOwned allows out-of-turn producer without blocking, while unreleased still blocks stop
        nextObs = undefined;
        const prodCall = await omp.toolCall("bash", { command: "ext-producer" }, "c2");
        assertEqual(prodCall.result, undefined);
        const stopBlocked = await omp.stop("try stop");
        assert(stopBlocked && "decision" in stopBlocked && stopBlocked.decision === "block");
        assertContains(stopBlocked.reason, "user/ext-watch#working");

        nextObs = { released: true, externalOwned: true, ext: { marker: "m2" } };
        await omp.toolResult("bash", { command: "ext-producer" }, "release", { toolCallId: "c2" });
        assertDeepEqual((observedRuns.at(-1)?.ext as Record<string, unknown>)?.["ext-prov"], { marker: "m1" });
        assertEqual(await omp.stop("released stop"), undefined);

        // Branch roundtrip preserves ext, then finish flow
        await omp.branchSession(omp.entries());
        nextObs = {
          active: true,
          facts: { started: "yes", finished: "yes" },
          replaceFacts: true,
          released: false,
          externalOwned: true,
          ext: { marker: "m3" },
        };
        await omp.toolCall("bash", { command: "ext-other" }, "c3");
        const r3 = await omp.toolResult("bash", { command: "ext-other" }, "finish", { toolCallId: "c3" });
        assertDeepEqual((observedRuns.at(-1)?.ext as Record<string, unknown>)?.["ext-prov"], { marker: "m2" });
        assert(r3 && "additionalContext" in r3 && r3.additionalContext.includes('step "done"'));
        assertEqual(await omp.stop("finished stop"), undefined);
      });

      // Part B: config.sessionBoundPatterns filtering vs default + built-in SESSION_BOUND
      await ctx.withSandbox(async (sbDefault) => {
        const keyDefault = computeProjectKey(sbDefault.repo);
        sbDefault.writeConfig({ autonomy: "auto", learnedWrites: "auto", sessionBoundPatterns: [] });

        await runFailAndFixEpisode(sbDefault, "sb-def-1", {
          failCmd: "my-orch-cli check",
          errorText: "Error: widget failed (code 1)",
          fixCmd: "my-orch-cli sync",
        });
        await runFailAndFixEpisode(sbDefault, "sb-def-2", {
          failCmd: "my-orch-cli check",
          errorText: "Error: widget failed (code 2)",
          fixCmd: "my-orch-cli sync",
        });
        // Built-in SESSION_BOUND with --thread thr_... must never be learned even with []
        await runFailAndFixEpisode(sbDefault, "sb-builtin-1", {
          failCmd: "acme comms send",
          errorText: "Error: builtin failed (code 1)",
          fixCmd: "acme comms send --thread thr_deadbeef0000",
        });
        await runFailAndFixEpisode(sbDefault, "sb-builtin-2", {
          failCmd: "acme comms send",
          errorText: "Error: builtin failed (code 2)",
          fixCmd: "acme comms send --thread thr_deadbeef0000",
        });

        const runner = await startOmpDriver({ cwd: sbDefault.repo, sandbox: sbDefault, newWriterId: () => "def-learn" });
        await runner.command("learn");
        const learned = listLearnedFiles(sbDefault, keyDefault).map((f) => readFileSync(f, "utf8"));
        assert(
          learned.some((c) => c.includes("my-orch-cli sync")),
          "default config must learn bare my-orch-cli sync fix",
        );
        assert(
          !learned.some((c) => c.includes("thr_deadbeef0000")),
          "built-in SESSION_BOUND must never be learned",
        );
      });

      await ctx.withSandbox(async (sbFiltered) => {
        const keyFiltered = computeProjectKey(sbFiltered.repo);
        sbFiltered.writeConfig({
          autonomy: "auto",
          learnedWrites: "auto",
          sessionBoundPatterns: ["\\bmy-orch-cli\\b"],
        });

        await runFailAndFixEpisode(sbFiltered, "sb-flt-1", {
          failCmd: "my-orch-cli check",
          errorText: "Error: widget failed (code 1)",
          fixCmd: "my-orch-cli sync",
        });
        await runFailAndFixEpisode(sbFiltered, "sb-flt-2", {
          failCmd: "my-orch-cli check",
          errorText: "Error: widget failed (code 2)",
          fixCmd: "my-orch-cli sync",
        });
        // Normal uv sync fix in the same sandbox must still learn
        await runFailAndFixEpisode(sbFiltered, "sb-uv-1", {
          failCmd: "uv run normal.py",
          errorText: "Error: normal failed (code 1)",
          fixCmd: "uv sync",
        });
        await runFailAndFixEpisode(sbFiltered, "sb-uv-2", {
          failCmd: "uv run normal.py",
          errorText: "Error: normal failed (code 2)",
          fixCmd: "uv sync",
        });

        const runner = await startOmpDriver({ cwd: sbFiltered.repo, sandbox: sbFiltered, newWriterId: () => "flt-learn" });
        await runner.command("learn");
        const learned = listLearnedFiles(sbFiltered, keyFiltered).map((f) => readFileSync(f, "utf8"));
        assert(
          !learned.some((c) => c.includes("my-orch-cli")),
          "sessionBoundPatterns must suppress matching candidate",
        );
        assert(
          learned.some((c) => c.includes("uv sync")),
          "normal uv sync fix must still be learned alongside sessionBoundPatterns",
        );
      });
    },
  },

  // =========================================================================
  // F-HOST-PROVIDER — TIER 2 (5 Cases)
  // =========================================================================
  {
    id: "E2E-PROV-T2-01",
    tier: 2,
    area: 2,
    features: ["F-HOST-PROVIDER"],
    wave: "v0.2-target",
    timeoutMs: 15_000,
    name: "enrichRefusal() throwing, rejecting, or timing out fails open without crashing host",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        sb.writeUserFile(
          "r-block.md",
          [
            "---",
            "on: tool",
            "match: command~^e",
            "do: block",
            "---",
            "Base refusal.",
          ].join("\n"),
        );

        let mode = 0;
        const provider: HostProviderShape = {
          id: "prov-enrich-fail-open",
          enrichRefusal() {
            const cur = mode++;
            if (cur === 0) throw new Error("sync enrich blowup");
            if (cur === 1) return Promise.reject(new Error("async enrich blowup"));
            return new Promise<string | undefined>(() => {});
          },
        };

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          providers: [provider],
        });

        for (const cmd of ["e-sync", "e-reject", "e-hang"]) {
          const res = await omp.toolCall("bash", { command: cmd });
          assertDefined(res.result);
          assert("block" in res.result && res.result.block === true);
          assertEqual(
            res.result.reason,
            "Base refusal.\n— reflex user/r-block",
            `enrichRefusal failure (${cmd}) must fail open to base refusal`,
          );
        }
      });
    },
  },

  {
    id: "E2E-PROV-T2-02",
    tier: 2,
    area: 2,
    features: ["F-HOST-PROVIDER"],
    wave: "v0.2-target",
    timeoutMs: 15_000,
    name: "beforeBlock() / exemptTool() failures fail closed and mid-flight switchSession isolates stale results",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        for (const [id, cmd] of [
          ["b1", "^op1"],
          ["b2", "^op2"],
          ["b3", "^op3"],
          ["b4", "^op4"],
          ["b5", "^op5"],
        ] as const) {
          sb.writeUserFile(
            `${id}.md`,
            [
              "---",
              "on: tool",
              `match: command~${cmd}`,
              "do: block",
              "once: session",
              "---",
              `Blocked ${id}.`,
            ].join("\n"),
          );
        }

        let midFlightEntered: { promise: Promise<void>; resolve: () => void } | undefined;
        let midFlightRelease: { promise: Promise<void>; resolve: () => void } | undefined;
        const makeDeferred = (): { promise: Promise<void>; resolve: () => void } => {
          let resolve!: () => void;
          const promise = new Promise<void>((res) => {
            resolve = res;
          });
          return { promise, resolve };
        };
        let callIndex = 0;

        const provider: HostProviderShape = {
          id: "prov-fail-closed",
          exemptTool(_rule, signal) {
            if ((signal.fields.command ?? "").startsWith("op5")) {
              throw new Error("exemptTool crash");
            }
            return false;
          },
          async beforeBlock(_rule, signal, pCtx) {
            const cmd = signal.fields.command ?? "";
            if (cmd.startsWith("op1")) return false;
            if (cmd.startsWith("op2")) throw new Error("beforeBlock throw");
            if (cmd.startsWith("op3")) return new Promise<boolean>(() => {});
            if (cmd.startsWith("op4")) {
              callIndex++;
              if (callIndex === 1) {
                midFlightEntered?.resolve();
                await midFlightRelease?.promise;
                pCtx.persist?.("test.stale", { bad: true });
                return true;
              }
              return false;
            }
            return false;
          },
        };

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          sessionId: "session-A",
          providers: [provider],
        });

        // op1: returns false -> fail closed + spend
        const r1 = await omp.toolCall("bash", { command: "op1" });
        assert(r1.result && "block" in r1.result && r1.result.block === true);
        assertContains(r1.result.reason, "user/b1");

        // op2: throws -> fail closed + spend
        const r2 = await omp.toolCall("bash", { command: "op2" });
        assert(r2.result && "block" in r2.result && r2.result.block === true);
        assertContains(r2.result.reason, "user/b2");

        // op3: hangs (>3s timeout) -> fail closed + spend
        const r3 = await omp.toolCall("bash", { command: "op3" });
        assert(r3.result && "block" in r3.result && r3.result.block === true);
        assertContains(r3.result.reason, "user/b3");

        // op5: exemptTool throws -> fail closed + spend
        const r5 = await omp.toolCall("bash", { command: "op5" });
        assert(r5.result && "block" in r5.result && r5.result.block === true);
        assertContains(r5.result.reason, "user/b5");
        assertEqual(omp.entries().filter((e) => e.customType === "dev.reflex.spent").length, 4);

        // op4: mid-flight switchSession("session-B") must discard stale persist/response
        midFlightEntered = makeDeferred();
        midFlightRelease = makeDeferred();
        const pending = omp.toolCall("bash", { command: "op4" });
        await midFlightEntered.promise;
        await omp.switchSession("session-B");
        midFlightRelease.resolve();
        const r4Stale = await pending;
        assertEqual(r4Stale.result, undefined, "stale mid-flight tool_call must return undefined");
        assert(
          !omp.entries().some((e) => e.customType === "test.stale"),
          "stale ctx.persist must be ignored after switchSession",
        );

        // Subsequent op4 in session-B (beforeBlock returns false) must block cleanly
        const r4Fresh = await omp.toolCall("bash", { command: "op4" });
        assert(r4Fresh.result && "block" in r4Fresh.result && r4Fresh.result.block === true);
        assertContains(r4Fresh.result.reason, "user/b4");
      });
    },
  },

  {
    id: "E2E-PROV-T2-03",
    tier: 2,
    area: 2,
    features: ["F-HOST-PROVIDER"],
    wave: "v0.2-target",
    name: "FlowRunSnapshot legacy ledger* migration into ext on restore() and malformed ext tolerance",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const ledgerRaw = [
          "---",
          "flow: 1",
          "start: result text~(?!) ",
          "---",
          "## facts",
          "dispatched: yes",
          "completed: yes",
          "",
          "## closed",
          "when: completed=yes",
          "terminal: done",
          "Closed.",
          "",
          "## work",
          "when: dispatched=yes",
          "act: command~^acme-reflex-ledger$",
          "ok: text~^closed$ => completed=yes",
          "Working.",
          "",
          "## dispatch",
          "when: dispatched=?",
          "act: command~^acme-reflex-ledger$",
          "ok: text~^work$ => dispatched=yes",
          "Dispatch.",
        ].join("\n");
        const parentRaw = [
          "---",
          "flow: 1",
          "start: prompt text~^go$",
          "---",
          "## facts",
          "",
          "## run_child",
          "when: child-ext=?",
          "run: user/child-ext",
          "Run child.",
          "",
          "## done",
          "when: child-ext=done|wait|user",
          "terminal: done",
          "Done.",
        ].join("\n");
        const childRaw = [
          "---",
          "flow: 1",
          "start: parent",
          "---",
          "## facts",
          "ready: yes",
          "",
          "## wait",
          "when: ready=?",
          "act: command~^child-act$",
          "ok: text~^ok$ => ready=yes",
          "Wait.",
          "",
          "## done",
          "when: ready=yes",
          "terminal: done",
          "Child done.",
        ].join("\n");

        sb.writeUserFile("ledger-close.md", ledgerRaw);
        sb.writeUserFile("parent-ext.md", parentRaw);
        sb.writeUserFile("child-ext.md", childRaw);

        const hLedger = sha256(ledgerRaw);
        const hParent = sha256(parentRaw);
        const hChild = sha256(childRaw);

        const observedRuns: (FlowRunSnapshotShape | undefined)[] = [];
        const provider: HostProviderShape = {
          id: "obs-ext",
          async observeExternalFlow(_flow, run) {
            observedRuns.push(run);
            return undefined;
          },
        };

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          providers: [provider],
        });

        // 1. Singleton legacy unreleased
        await omp.branchSession([
          {
            type: "custom",
            customType: "dev.reflex.flow",
            data: {
              key: "user/ledger-close",
              run: {
                hash: hLedger,
                active: true,
                gen: "g1",
                facts: { dispatched: { v: "yes", ts: 1, calls: 0 } },
                stuck: 0,
                blocks: 0,
                ledgerId: '["owner","thr_1","k","evt-0"]',
                ledgerMarker: '["owner","thr_1","k","evt-0"]:work',
                ledgerHistory: ['["owner","thr_1","k","evt-0"]:work'],
                ledgerReleased: false,
              },
            },
          },
        ]);
        const guard1 = await omp.toolCall("bash", { command: "acme-reflex-ledger" }, "g1");
        assert(
          !(guard1.result && "block" in guard1.result && guard1.result.block === true),
          "externalOwned migrated run skips guardTool block",
        );
        const stop1 = await omp.stop("done");
        assert(stop1 && "decision" in stop1 && stop1.decision === "block");
        assertContains(stop1.reason, "user/ledger-close#work");
        const snap1 = [...omp.entries()].reverse().find((e) => e.customType === "dev.reflex.flow")?.data as {
          run: FlowRunSnapshotShape;
        };
        assertEqual("ledgerId" in snap1.run, false);
        assertEqual("ledgerMarker" in snap1.run, false);
        assertEqual("ledgerHistory" in snap1.run, false);
        assertEqual("ledgerReleased" in snap1.run, false);
        assertDeepEqual(snap1.run.ext, {
          host: {
            ledgerId: '["owner","thr_1","k","evt-0"]',
            ledgerMarker: '["owner","thr_1","k","evt-0"]:work',
            ledgerHistory: ['["owner","thr_1","k","evt-0"]:work'],
            ledgerReleased: false,
          },
          _reflex: { externalOwned: true },
        });

        // 2. Singleton legacy released
        observedRuns.length = 0;
        await omp.branchSession([
          {
            type: "custom",
            customType: "dev.reflex.flow",
            data: {
              key: "user/ledger-close",
              run: {
                hash: hLedger,
                active: true,
                gen: "g2",
                facts: { dispatched: { v: "yes", ts: 1, calls: 0 } },
                stuck: 0,
                blocks: 0,
                ledgerId: '["owner","thr_1"]',
                ledgerMarker: '["owner","thr_1"]:work',
                ledgerHistory: ['["owner","thr_1"]:work'],
                ledgerReleased: true,
              },
            },
          },
        ]);
        assertEqual(await omp.stop("done"), undefined, "legacy ledgerReleased=true must release stop");
        await omp.toolCall("bash", { command: "echo hi" }, "obs1");
        await omp.toolResult("bash", { command: "echo hi" }, "ok", { toolCallId: "obs1" });
        const seenLedgerRun = observedRuns.find((r) => r?.hash === hLedger);
        assertDefined(seenLedgerRun);
        assertDeepEqual(seenLedgerRun.ext, {
          host: {
            ledgerId: '["owner","thr_1"]',
            ledgerMarker: '["owner","thr_1"]:work',
            ledgerHistory: ['["owner","thr_1"]:work'],
            ledgerReleased: true,
          },
          _reflex: { released: true, externalOwned: true },
        });

        // 3. Stacked legacy migration
        await omp.branchSession([
          {
            type: "custom",
            customType: "dev.reflex.flow",
            data: {
              key: "user/parent-ext",
              run: {
                hash: hParent,
                active: true,
                gen: "gp",
                facts: {},
                stuck: 0,
                blocks: 0,
                ledgerReleased: true,
              },
              stack: {
                version: 1,
                disposition: "Continue",
                frames: [
                  {
                    key: "user/parent-ext",
                    run: {
                      hash: hParent,
                      active: true,
                      gen: "gp",
                      facts: {},
                      stuck: 0,
                      blocks: 0,
                      ledgerReleased: true,
                    },
                  },
                  {
                    key: "user/child-ext",
                    parentStep: "run_child",
                    run: {
                      hash: hChild,
                      active: true,
                      gen: "gc",
                      facts: {},
                      stuck: 0,
                      blocks: 0,
                      ledgerId: '["o","t"]',
                      ledgerHistory: ["ok"],
                      ledgerReleased: false,
                    },
                  },
                ],
              },
            },
          },
        ]);
        const caRes = await omp.toolCall("bash", { command: "child-act" }, "ca1");
        assert(
          !(caRes.result && "block" in caRes.result && caRes.result.block === true),
          "externalOwned child frame skips guardTool block",
        );
        const stop3 = await omp.stop("done");
        assert(stop3 && "decision" in stop3 && stop3.decision === "block");
        assertContains(stop3.reason, "user/child-ext#wait");
        const snap3 = [...omp.entries()].reverse().find((e) => e.customType === "dev.reflex.flow")?.data as {
          run: FlowRunSnapshotShape;
          stack?: { frames: { run: FlowRunSnapshotShape }[] };
        };
        assertEqual("ledgerReleased" in snap3.run, false);
        assertDeepEqual(snap3.run.ext, {
          host: { ledgerReleased: true },
          _reflex: { released: true },
        });
        const childFrameRun = snap3.stack!.frames[1]!.run;
        assertEqual("ledgerId" in childFrameRun, false);
        assertDeepEqual(childFrameRun.ext, {
          host: { ledgerId: '["o","t"]', ledgerHistory: ["ok"], ledgerReleased: false },
          _reflex: { externalOwned: true },
        });

        // 4. Malformed ext on singleton tolerated & stripped
        await omp.branchSession([
          {
            type: "custom",
            customType: "dev.reflex.flow",
            data: {
              key: "user/ledger-close",
              run: {
                hash: hLedger,
                active: true,
                gen: "g3",
                facts: { dispatched: { v: "yes", ts: 1, calls: 0 } },
                stuck: 0,
                blocks: 0,
                ext: ["not-an-object"],
                ledgerId: 123,
                ledgerHistory: [123, "ok"],
                ledgerReleased: "yes",
              },
            },
          },
        ]);
        const stop4 = await omp.stop("done");
        assert(stop4 && "decision" in stop4 && stop4.decision === "block");
        assertContains(stop4.reason, "user/ledger-close#work");
        const snap4 = [...omp.entries()].reverse().find((e) => e.customType === "dev.reflex.flow")?.data as {
          run: FlowRunSnapshotShape;
        };
        assertEqual(snap4.run.ext, undefined, "invalid ext and invalid legacy fields must be stripped");
        assertEqual("ledgerId" in snap4.run, false);

        // 5. Malformed ext on stacked snapshot safely discarded
        await omp.branchSession([
          {
            type: "custom",
            customType: "dev.reflex.flow",
            data: {
              key: "user/parent-ext",
              run: { hash: hParent, active: true, gen: "gp", facts: {}, stuck: 0, blocks: 0 },
              stack: {
                version: 1,
                disposition: "Continue",
                frames: [
                  {
                    key: "user/parent-ext",
                    run: {
                      hash: hParent,
                      active: true,
                      gen: "gp",
                      facts: {},
                      stuck: 0,
                      blocks: 0,
                      ext: ["bad"],
                    },
                  },
                ],
              },
            },
          },
        ]);
        const discards = sb.readLogsOfKind("flow").filter((r) => r.event === "discard");
        assert(
          discards.some((r) => r.reason === "invalid stack snapshot"),
          "malformed ext on stacked snapshot must discard cleanly",
        );
      });
    },
  },

  {
    id: "E2E-PROV-T2-04",
    tier: 2,
    area: 2,
    features: ["F-HOST-PROVIDER"],
    wave: "v0.2-target",
    name: "Malformed/empty-matching/overlong/non-array config.sessionBoundPatterns fall back safely",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const projKey = computeProjectKey(sb.repo);
        sb.writeConfig({
          autonomy: "auto",
          learnedWrites: "auto",
          sessionBoundPatterns: [
            "[unclosed",
            "a*",
            "(?:)",
            "",
            "   ",
            "command~^bad",
            "x".repeat(301),
            123,
            null,
            "\\bcustom-session-cmd\\b",
          ],
        });

        await runFailAndFixEpisode(sb, "t204-s1", {
          failCmd: "custom-session-cmd check",
          errorText: "Error: custom-cmd failed (code 1)",
          fixCmd: "custom-session-cmd fix",
        });
        await runFailAndFixEpisode(sb, "t204-s2", {
          failCmd: "custom-session-cmd check",
          errorText: "Error: custom-cmd failed (code 2)",
          fixCmd: "custom-session-cmd fix",
        });

        await runFailAndFixEpisode(sb, "t204-v1", {
          failCmd: "valid-tool check",
          errorText: "Error: valid-tool failed (code 1)",
          fixCmd: "valid-tool fix",
        });
        await runFailAndFixEpisode(sb, "t204-v2", {
          failCmd: "valid-tool check",
          errorText: "Error: valid-tool failed (code 2)",
          fixCmd: "valid-tool fix",
        });

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, newWriterId: () => "t204-learn" });
        await omp.command("learn");
        const learned = listLearnedFiles(sb, projKey).map((f) => readFileSync(f, "utf8"));
        assert(
          learned.some((c) => c.includes("valid-tool fix")),
          "empty-matching/invalid entries must not disable valid learning",
        );
        assert(
          !learned.some((c) => c.includes("custom-session-cmd fix")),
          "valid custom-session-cmd entry must still filter alongside invalid entries",
        );
      });

      await ctx.withSandbox(async (sbNonArray) => {
        const projKey = computeProjectKey(sbNonArray.repo);
        sbNonArray.writeConfig({
          autonomy: "auto",
          learnedWrites: "auto",
          sessionBoundPatterns: "acme orch",
        });

        await runFailAndFixEpisode(sbNonArray, "t204-na-1", {
          failCmd: "custom-session-cmd check",
          errorText: "Error: custom-cmd failed (code 1)",
          fixCmd: "custom-session-cmd fix",
        });
        await runFailAndFixEpisode(sbNonArray, "t204-na-2", {
          failCmd: "custom-session-cmd check",
          errorText: "Error: custom-cmd failed (code 2)",
          fixCmd: "custom-session-cmd fix",
        });
        await runFailAndFixEpisode(sbNonArray, "t204-na-b1", {
          failCmd: "uv run b.py",
          errorText: "Error: b failed (code 1)",
          fixCmd: "runner --terminal term_abcd1234",
        });
        await runFailAndFixEpisode(sbNonArray, "t204-na-b2", {
          failCmd: "uv run b.py",
          errorText: "Error: b failed (code 2)",
          fixCmd: "runner --terminal term_abcd1234",
        });

        const omp = await startOmpDriver({
          cwd: sbNonArray.repo,
          sandbox: sbNonArray,
          newWriterId: () => "t204-na-learn",
        });
        await omp.command("learn");
        const learned = listLearnedFiles(sbNonArray, projKey).map((f) => readFileSync(f, "utf8"));
        assert(
          learned.some((c) => c.includes("custom-session-cmd fix")),
          "non-array sessionBoundPatterns must fall back to []",
        );
        assert(
          !learned.some((c) => c.includes("term_abcd1234")),
          "built-in SESSION_BOUND must remain active on non-array fallback",
        );
      });
    },
  },

  {
    id: "E2E-PROV-T2-05",
    tier: 2,
    area: 2,
    features: ["F-HOST-PROVIDER"],
    wave: "v0.2-target",
    name: "dist/reflex.js has zero hardcoded downstream orchestrator behavior when no provider is registered",
    async run(ctx) {
      const bundlePath = join(ctx.repoRoot, "dist", "reflex.js");
      const bundleSource = readFileSync(bundlePath, "utf8");
      for (const forbidden of [
        "acme-reflex-ledger",
        "acme orch",
        "createAcmeProvider",
        "dev.reflex.acme-attached",
      ]) {
        assertNotContains(
          bundleSource,
          forbidden,
          `dist/reflex.js must not hardcode downstream orchestrator identifier ${forbidden}`,
        );
      }

      // When the private release scrub policy is present in this checkout, verify dist/reflex.js against it
      // so actual downstream/internal identifiers cannot be reintroduced without failing this artifact check.
      const releaseScrubScript = join(ctx.repoRoot, "scripts", "release", "release.mjs");
      if (existsSync(releaseScrubScript)) {
        const scrubRes = await runNodeBundle(
          ctx.repoRoot,
          join("scripts", "release", "release.mjs"),
          ["scrub", "--path", bundlePath],
        );
        assertEqual(
          scrubRes.status,
          0,
          `dist/reflex.js must pass release scrub policy: ${scrubRes.stdout}${scrubRes.stderr}`,
        );
      }

      await ctx.withSandbox(async (sb) => {
        // User rules/flows simulating external orchestrator commands/receipts without any provider
        sb.writeUserFile(
          "block-acme-orch.md",
          [
            "---",
            "on: tool",
            "match: command~^acme\\s+orch\\s+open",
            "do: block",
            "---",
            "Blocked acme orch open.",
          ].join("\n"),
        );
        sb.writeUserFile(
          "keyed.md",
          [
            "---",
            "flow: 1",
            "start: tool command~^work\\b",
            "key: thread",
            "---",
            "## facts",
            "done: yes",
            "## work",
            "when: done=?",
            "act: command~^work\\b",
            "ok: text~^ok$ => done=yes",
            "Work.",
            "## finished",
            "when: done=yes",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );
        sb.writeUserFile(
          "ledger-close.md",
          [
            "---",
            "flow: 1",
            "start: result text~(?!)",
            "---",
            "## facts",
            "dispatched: yes",
            "## work",
            "when: dispatched=?",
            "act: command~^acme-reflex-ledger$",
            "ok: text~^ok$ => dispatched=yes",
            "Wait.",
            "## done",
            "when: dispatched=yes",
            "terminal: done",
            "Done.",
          ].join("\n"),
        );

        const fakeBin = join(sb.root, "fake-bin");
        const sentinel = join(sb.out, "acme-ledger-invoked.txt");
        mkdirSync(fakeBin, { recursive: true });
        if (process.platform === "win32") {
          writeFileSync(join(fakeBin, "acme-reflex-ledger.cmd"), `@echo spawned > "${sentinel}"\r\n`);
        } else {
          const scriptPath = join(fakeBin, "acme-reflex-ledger");
          writeFileSync(scriptPath, `#!/bin/sh\necho spawned > "${sentinel}"\n`);
          chmodSync(scriptPath, 0o755);
        }

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          useDefaultExport: true,
          env: {
            PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}`,
          },
        });

        await omp.prompt("continue thr_1234567890");
        assert(
          !omp.entries().some((e) => e.customType === "dev.reflex.acme-attached"),
          "default export must not emit dev.reflex.acme-attached",
        );

        const blocked = await omp.toolCall("bash", { command: "acme orch open --objective x" });
        assert(
          blocked.result && "block" in blocked.result && blocked.result.block === true,
          "default export must not exempt acme orch open as bootstrap",
        );

        await omp.toolCall("bash", { command: "work start" }, "w1");
        await omp.toolResult(
          "bash",
          { command: "work start" },
          JSON.stringify({ session_claim: { thread: "thr_1234567890" } }),
          { toolCallId: "w1" },
        );
        assert(
          sb.readLogsOfKind("flow").some((r) => r.event === "reject" && r.reason === "no confirmed claim"),
          "default export must not extract custom orchestrator session_claim receipts",
        );

        assertEqual(existsSync(sentinel), false, "default export must never spawn acme-reflex-ledger");
        assertEqual(
          omp.execCalls.filter((c) => c.cmd.includes("acme-reflex-ledger")).length,
          0,
          "default export must never call pi.exec for acme-reflex-ledger",
        );
      });
    },
  },

  // =========================================================================
  // F-LOG-ROTATION — TIER 1 (5 Cases)
  // =========================================================================
  {
    id: "E2E-ROT-T1-01",
    tier: 1,
    area: 2,
    features: ["F-LOG-ROTATION"],
    wave: "v0.2-target",
    name: "Active JSONL log rotates cleanly at 16 MiB without dropping or corrupting the triggering append",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const projKey = computeProjectKey(sb.repo);
        const activePath = join(sb.home, "log", `${projKey}.jsonl`);
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 64);

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          newWriterId: () => "rot-t1-01",
        });
        await omp.prompt("ROTATION_TRIGGER_MARKER_01");
        await omp.shutdown();

        const { archives, allFiles } = discoverLogSegments(sb.home, projKey);
        assert(archives.length >= 1, "expected at least 1 rotated archive segment after crossing 16 MiB");
        assert(existsSync(activePath), "expected active log file to exist after rotation");
        assert(
          statSync(activePath).size < MAX_LOG_BYTES,
          `active log size (${statSync(activePath).size}) must stay below 16 MiB`,
        );

        const { rows, invalidLines } = readAllJsonlRows(allFiles);
        assertEqual(invalidLines.length, 0, "all lines across active and archive segments must be valid JSON");
        assert(
          rows.some((r) => r.kind === "prompt" && r.text === "ROTATION_TRIGGER_MARKER_01"),
          "triggering prompt append must be preserved across rotation",
        );
      });
    },
  },

  {
    id: "E2E-ROT-T1-02",
    tier: 1,
    area: 2,
    features: ["F-LOG-ROTATION"],
    wave: "v0.2-target",
    name: "Log readers (status, report, learn, reflex-report.mjs, export-evidence.ts) span rotated + active logs",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const projKey = computeProjectKey(sb.repo);
        const day = "2026-10-01";
        const ts1 = Date.parse(`${day}T10:00:00.000Z`);
        const ts2 = Date.parse(`${day}T12:00:00.000Z`);

        sb.writeConfig({
          autonomy: "auto",
          learnedWrites: "auto",
          holdout: 0,
        });
        const watchRule = [
          "---",
          "on: result",
          "match: Error: cross-seg",
          "do: inject",
          "---",
          "Check cross-seg.",
        ].join("\n");
        sb.writeUserFile("r-watch.md", watchRule);
        const watchHash = sha256(watchRule);

        const activePath = join(sb.home, "log", `${projKey}.jsonl`);
        const session1Rows: Record<string, unknown>[] = [
          { ts: ts1, kind: "session", project: projKey, active: 1, shadow: 0, host: "omp", session: "rot-seg-s1", root: sb.repo },
          { ts: ts1 + 1, kind: "tool", tool: "bash", command: "uv run seg.py", call: "s1-c1", session: "rot-seg-s1", root: sb.repo },
          { ts: ts1 + 2, kind: "result", tool: "bash", error: true, text: "Error: cross-seg failure (code 1)", call: "s1-c1", session: "rot-seg-s1", root: sb.repo },
          { ts: ts1 + 3, kind: "fired", reflex: "r-watch", hash: watchHash, event: "result", action: "inject", shadow: false, delivered: true, snippet: "Check cross-seg.", call: "s1-c1", session: "rot-seg-s1", root: sb.repo },
          { ts: ts1 + 4, kind: "tool", tool: "bash", command: "uv run seg.py", call: "s1-c1b", session: "rot-seg-s1", root: sb.repo },
          { ts: ts1 + 5, kind: "result", tool: "bash", error: true, text: "Error: cross-seg failure (code 3)", call: "s1-c1b", session: "rot-seg-s1", root: sb.repo },
          { ts: ts1 + 6, kind: "tool", tool: "bash", command: "uv sync", call: "s1-c2", session: "rot-seg-s1", root: sb.repo },
          { ts: ts1 + 7, kind: "result", tool: "bash", error: false, text: "ok", call: "s1-c2", session: "rot-seg-s1", root: sb.repo },
          { ts: ts1 + 8, kind: "end", session: "rot-seg-s1", root: sb.repo },
        ];
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 64, { prefixRows: session1Rows, ts: ts1 + 10 });

        let clock = ts2;
        const realNow = Date.now;
        Date.now = () => ++clock;
        try {
          const omp = await startOmpDriver({
            cwd: sb.repo,
            sandbox: sb,
            newWriterId: () => "rot-seg-s2",
            now: () => ++clock,
          });
          await omp.toolCall("bash", { command: "uv run seg.py" }, "s2-c1");
          await omp.toolResult("bash", { command: "uv run seg.py" }, "Error: cross-seg failure (code 2)", {
            toolCallId: "s2-c1",
            isError: true,
          });
          await omp.toolCall("bash", { command: "uv sync" }, "s2-c2");
          await omp.toolResult("bash", { command: "uv sync" }, "ok", { toolCallId: "s2-c2", isError: false });
          await omp.shutdown();
        } finally {
          Date.now = realNow;
        }

        const { archives } = discoverLogSegments(sb.home, projKey);
        assert(archives.length >= 1, "expected rotated archive segment containing Session 1");

        const reader = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          newWriterId: () => "rot-seg-reader",
          now: () => ++clock,
        });

        await reader.command("status");
        const statusOut = reader.lastNotify() ?? "";
        assertContains(statusOut, `reflex project ${projKey}`);

        await reader.command("report");
        const reportOut = reader.lastNotify() ?? "";
        assertNotContains(reportOut, "pool incomplete", "report must treat rotated segments as complete pool");

        await reader.command("learn");
        const learnedFiles = listLearnedFiles(sb, projKey);
        assert(
          learnedFiles.some((f) => readFileSync(f, "utf8").includes("uv sync")),
          "learn must combine Session 1 (archive) and Session 2 (active) to mine uv sync",
        );

        const repRes = await runNodeBundle(
          ctx.repoRoot,
          "scripts/reflex-report.mjs",
          ["--home", sb.home, "--project", projKey, "--json"],
          { env: sb.env() },
        );
        assertEqual(repRes.status, 0, `reflex-report.mjs failed: ${repRes.stderr}`);
        const repJson = JSON.parse(repRes.stdout) as { reflexes: { id: string; matches: number }[] };
        const watchStat = repJson.reflexes.find((r) => r.id === "r-watch");
        assertDefined(watchStat, "reflex-report.mjs must aggregate r-watch across archive + active");
        assertEqual(watchStat.matches, 2, "reflex-report.mjs must count both Session 1 (archive) and Session 2 (active)");

        const exportPath = join(sb.out, "evidence.json");
        const expRes = await runBunScript(
          ctx.repoRoot,
          "scripts/export-evidence.ts",
          ["--home", sb.home, "--day", day, "--out", exportPath],
          { env: sb.env() },
        );
        assertEqual(expRes.status, 0, `export-evidence.ts failed: ${expRes.stderr}`);
        const envelope = JSON.parse(readFileSync(exportPath, "utf8")) as {
          rules: { hash: string; sessions: number; fires: number }[];
        };
        const expRule = envelope.rules.find((r) => r.hash === watchHash);
        assertDefined(expRule, "export-evidence must include r-watch rule");
        assertEqual(expRule.sessions, 2, "export-evidence must count sessions across archive + active");
        assertEqual(expRule.fires, 2, "export-evidence must count fires across archive + active");
      });
    },
  },

  {
    id: "E2E-ROT-T1-03",
    tier: 1,
    area: 2,
    features: ["F-LOG-ROTATION"],
    wave: "v0.2-target",
    name: "Retiring a rule via verdict/review records its 16-hex canonical identity in <home>/tombstones.json",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const { projKey, retiredIdentity } = await createPromoteAndRetireRule(sb, {
          prefix: "t103",
          failCmd: "uv run app.py",
          errorPrefix: "Error: widget failed",
          fixCmd: "uv sync",
        });

        const { activePath, allFiles } = discoverLogSegments(sb.home, projKey);
        const { rows } = readAllJsonlRows(allFiles);
        const verdictRows = rows.filter((r) => r.kind === "verdict");
        assert(verdictRows.length >= 1, "expected verdict log row on retirement");
        assert(
          verdictRows.some((r) => r.identity === retiredIdentity),
          "expected verdict row carrying 16-hex canonical identity",
        );

        const tombPath = join(sb.home, "tombstones.json");
        assert(!existsSync(tombPath), "unrotated verdict must not create <home>/tombstones.json prematurely");

        // Trigger 16 MiB log rotation preserving existing rows so verdict rows index into <home>/tombstones.json.
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 64, { prefixRows: rows });
        const rotTrigger = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          newWriterId: () => "t103-rotator",
        });
        await rotTrigger.prompt("ROTATE_VERDICT_TOMBSTONE");
        await rotTrigger.shutdown();

        const { archives } = discoverLogSegments(sb.home, projKey);
        assert(archives.length >= 1, "expected log rotation to create archive segment");

        assert(existsSync(tombPath), "expected <home>/tombstones.json to be created on log rotation");
        const raw = readFileSync(tombPath, "utf8");
        JSON.parse(raw);
        assertMatches(retiredIdentity, /^[0-9a-f]{16}$/);
        assertContains(raw, retiredIdentity, "tombstones.json must record retired 16-hex identity");
      });
    },
  },

  {
    id: "E2E-ROT-T1-04",
    tier: 1,
    area: 2,
    features: ["F-LOG-ROTATION"],
    wave: "v0.2-target",
    name: "Subsequent learn and distill (+ review) on same error/signature never resurrect tombstoned identity",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const { projKey, retiredIdentity, learnedMeta } = await createPromoteAndRetireRule(sb, {
          prefix: "t104",
          failCmd: "uv run app.py",
          errorPrefix: "Error: widget failed",
          fixCmd: "uv sync",
        });

        // Trigger 16 MiB log rotation preserving existing rows so verdict rows index into <home>/tombstones.json.
        const activePath = join(sb.home, "log", `${projKey}.jsonl`);
        const existingRows = readAllJsonlRows([activePath]).rows;
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 64, { prefixRows: existingRows });
        const rotTrigger = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          newWriterId: () => "t104-rotator",
        });
        await rotTrigger.prompt("ROTATE_VERDICT_TOMBSTONE");
        await rotTrigger.shutdown();

        const tombPath = join(sb.home, "tombstones.json");
        assert(existsSync(tombPath), "expected <home>/tombstones.json to exist after log rotation");
        const tombRaw = readFileSync(tombPath, "utf8");
        JSON.parse(tombRaw);
        assertContains(tombRaw, retiredIdentity, "tombstones.json must record retired identity");

        assert(
          !listLearnedFiles(sb, projKey).some(
            (f) => ruleIdentityDigestFromFile(f).identity === retiredIdentity,
          ),
          "retired identity must not exist on disk immediately after retirement",
        );

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          hasUI: true,
          newWriterId: () => "t104-resurrect",
          select: (_title, options) => options.find((o) => /^\d+\.\s+create\b/.test(o)) ?? "done",
        });
        await omp.command("learn");
        assert(
          !listLearnedFiles(sb, projKey).some(
            (f) => ruleIdentityDigestFromFile(f).identity === retiredIdentity,
          ),
          "subsequent learn must not resurrect tombstoned identity",
        );

        await omp.command("distill");
        const brief = omp.userMessages.at(-1)?.content ?? "";
        const clusterMatch = /## ([0-9a-f]{12})\b/.exec(brief);
        assertDefined(clusterMatch, `expected cluster id in distill brief: ${brief}`);

        const distillDir = join(sb.home, "distill");
        mkdirSync(distillDir, { recursive: true });
        writeFileSync(
          join(distillDir, `${projKey}.json`),
          JSON.stringify([
            {
              cluster: clusterMatch[1],
              on: learnedMeta.on,
              match: learnedMeta.source,
              body: learnedMeta.body,
            },
          ]),
          "utf8",
        );

        await omp.command("review");
        assert(
          !listLearnedFiles(sb, projKey).some(
            (f) => ruleIdentityDigestFromFile(f).identity === retiredIdentity,
          ),
          "distill + review must never resurrect tombstoned identity",
        );
        assert(
          omp.notifies.some((n) => n.message.includes("already rejected") || n.message.includes("rejected entries")),
          "expected explicit rejection diagnostic when attempting to resurrect tombstoned identity",
        );
      });
    },
  },

  {
    id: "E2E-ROT-T1-05",
    tier: 1,
    area: 2,
    features: ["F-LOG-ROTATION"],
    wave: "v0.2-target",
    name: "Tombstone immunity persists after rotated archive containing verdict row is removed",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const { projKey, retiredIdentity, learnedMeta } = await createPromoteAndRetireRule(sb, {
          prefix: "t105",
          failCmd: "uv run app.py",
          errorPrefix: "Error: widget failed",
          fixCmd: "uv sync",
        });

        // Pad active log (preserving existing verdict row inside it) up to 16 MiB - 64 and rotate.
        const activePath = join(sb.home, "log", `${projKey}.jsonl`);
        const existingRows = readAllJsonlRows([activePath]).rows;
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 64, { prefixRows: existingRows });

        const rotTrigger = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          newWriterId: () => "t105-rotator",
        });
        await rotTrigger.prompt("AGE_OUT_VERDICT_ARCHIVE");
        await rotTrigger.shutdown();

        const { archives } = discoverLogSegments(sb.home, projKey);
        assert(archives.length >= 1, "expected verdict row to rotate into archive");

        const tombPath = join(sb.home, "tombstones.json");
        assert(existsSync(tombPath), "expected <home>/tombstones.json to exist after log rotation");
        assertContains(readFileSync(tombPath, "utf8"), retiredIdentity);

        // Remove all rotated archives so ZERO verdict rows remain in any .jsonl file.
        for (const arch of archives) rmSync(arch, { force: true });
        const remainingRows = readAllJsonlRows([activePath]).rows;
        assertEqual(
          remainingRows.filter((r) => r.kind === "verdict").length,
          0,
          "active log must not contain aged-out verdict rows after archive deletion",
        );

        // Fresh 2-session failure + fix evidence cannot resurrect the tombstoned rule.
        await runFailAndFixEpisode(sb, "t105-fresh-1", {
          failCmd: "uv run app.py",
          errorText: "Error: widget failed (code 1)",
          fixCmd: "uv sync",
        });
        await runFailAndFixEpisode(sb, "t105-fresh-2", {
          failCmd: "uv run app.py",
          errorText: "Error: widget failed (code 2)",
          fixCmd: "uv sync",
        });

        const omp = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          hasUI: true,
          newWriterId: () => "t105-check",
          select: (_title, options) => options.find((o) => /^\d+\.\s+create\b/.test(o)) ?? "done",
        });
        await omp.command("learn");
        assert(
          !listLearnedFiles(sb, projKey).some(
            (f) => ruleIdentityDigestFromFile(f).identity === retiredIdentity,
          ),
          "tombstones.json must prevent learn resurrection after archive deletion",
        );

        await omp.command("distill");
        const brief = omp.userMessages.at(-1)?.content ?? "";
        const clusterMatch = /## ([0-9a-f]{12})\b/.exec(brief);
        assertDefined(clusterMatch, "expected distill cluster from fresh failure evidence");
        mkdirSync(join(sb.home, "distill"), { recursive: true });
        writeFileSync(
          join(sb.home, "distill", `${projKey}.json`),
          JSON.stringify([
            {
              cluster: clusterMatch[1],
              on: learnedMeta.on,
              match: learnedMeta.source,
              body: learnedMeta.body,
            },
          ]),
          "utf8",
        );
        await omp.command("review");
        assert(
          !listLearnedFiles(sb, projKey).some(
            (f) => ruleIdentityDigestFromFile(f).identity === retiredIdentity,
          ),
          "tombstones.json must prevent distill resurrection after archive deletion",
        );
      });
    },
  },

  // =========================================================================
  // F-LOG-ROTATION — TIER 2 (5 Cases)
  // =========================================================================
  {
    id: "E2E-ROT-T2-01",
    tier: 2,
    area: 2,
    features: ["F-LOG-ROTATION"],
    wave: "v0.2-target",
    name: "Rotation boundary exactness: 16 MiB - 1 read and < 16 MiB append do not rotate; crossing >= 16 MiB rotates cleanly",
    async run(ctx) {
      // Part A: 16 MiB - 1 read-only status never rotates; small append staying < 16 MiB does not rotate.
      await ctx.withSandbox(async (sb) => {
        const projKey = computeProjectKey(sb.repo);
        const activePath = join(sb.home, "log", `${projKey}.jsonl`);
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 1);

        const cc = createCCDriver({ sandbox: sb, sessionId: "rot-bva-read" });
        const statusRes = await cc.status();
        assertEqual(statusRes.status, 0);
        assertEqual(discoverLogSegments(sb.home, projKey).archives.length, 0, "read-only status at 16MiB-1 must not rotate");
        assertEqual(statSync(activePath).size, MAX_LOG_BYTES - 1);

        // Append strictly below 16 MiB
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 2048);
        const belowPrompt = await cc.prompt("below-cap");
        assertEqual(belowPrompt.status, 0);
        assertEqual(
          discoverLogSegments(sb.home, projKey).archives.length,
          0,
          "append staying strictly below 16 MiB must not rotate",
        );
        assert(statSync(activePath).size < MAX_LOG_BYTES);
        assert(readAllJsonlRows([activePath]).rows.some((r) => r.kind === "prompt" && r.text === "below-cap"));
      });

      // Part B: Crossing >= 16 MiB rotates cleanly without splitting/truncating any JSONL line.
      await ctx.withSandbox(async (sb) => {
        const projKey = computeProjectKey(sb.repo);
        const activePath = join(sb.home, "log", `${projKey}.jsonl`);
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 64);

        const cc = createCCDriver({ sandbox: sb, sessionId: "rot-bva-cross" });
        const crossRes = await cc.prompt("CROSS_BOUNDARY_LINE");
        assertEqual(crossRes.status, 0);

        const postRes = await cc.prompt("POST_BOUNDARY_LINE");
        assertEqual(postRes.status, 0);

        const { archives, allFiles } = discoverLogSegments(sb.home, projKey);
        assert(archives.length >= 1, "crossing >= 16 MiB must create rotated archive");
        assert(statSync(activePath).size < MAX_LOG_BYTES, "active log must be < 16 MiB post-rotation");

        const { rows, invalidLines } = readAllJsonlRows(allFiles);
        assertEqual(invalidLines.length, 0, "zero truncated/corrupt lines across boundary");
        assert(rows.some((r) => r.kind === "prompt" && r.text === "CROSS_BOUNDARY_LINE"));
        assert(rows.some((r) => r.kind === "prompt" && r.text === "POST_BOUNDARY_LINE"));
      });
    },
  },

  {
    id: "E2E-ROT-T2-02",
    tier: 2,
    area: 2,
    features: ["F-LOG-ROTATION"],
    wave: "v0.2-target",
    name: "Multiple sequential rotations preserve distinct archive files and all rows without overwriting prior segments",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const projKey = computeProjectKey(sb.repo);
        const activePath = join(sb.home, "log", `${projKey}.jsonl`);
        const cc = createCCDriver({ sandbox: sb, sessionId: "rot-multi" });

        // Epoch 1 -> Rotation 1
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 64, {
          prefixRows: [{ ts: Date.parse("2026-10-01T00:00:00.000Z"), kind: "prompt", text: "ARCHIVE_EPOCH_1_MARKER" }],
        });
        assertEqual((await cc.prompt("EPOCH_2_MARKER")).status, 0);
        const afterFirst = discoverLogSegments(sb.home, projKey);
        assertEqual(afterFirst.archives.length, 1, "expected 1 archive after first rotation");

        // Pad active log (keeping EPOCH_2_MARKER) -> Rotation 2
        const activeRowsAfterFirst = readAllJsonlRows([activePath]).rows;
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 64, { prefixRows: activeRowsAfterFirst });
        assertEqual((await cc.prompt("EPOCH_3_MARKER")).status, 0);

        const afterSecond = discoverLogSegments(sb.home, projKey);
        assert(
          afterSecond.archives.length >= 2,
          `expected >= 2 distinct archive files after 2 rotations, got ${afterSecond.archives.length}`,
        );
        assert(statSync(activePath).size < MAX_LOG_BYTES);

        const { rows, invalidLines } = readAllJsonlRows(afterSecond.allFiles);
        assertEqual(invalidLines.length, 0);
        assert(rows.some((r) => r.kind === "prompt" && r.text === "ARCHIVE_EPOCH_1_MARKER"));
        assert(rows.some((r) => r.kind === "prompt" && r.text === "EPOCH_2_MARKER"));
        assert(rows.some((r) => r.kind === "prompt" && r.text === "EPOCH_3_MARKER"));
      });
    },
  },

  {
    id: "E2E-ROT-T2-03",
    tier: 2,
    area: 2,
    features: ["F-LOG-ROTATION"],
    wave: "v0.2-target",
    name: "Corrupt/truncated <home>/tombstones.json fails safe without crashing hosts, wiping file, or resurrecting verdict rules",
    async run(ctx) {
      for (const corruptPayload of ["{corrupt-tombstone", "null", "123"]) {
        await ctx.withSandbox(async (sb) => {
          const { projKey, retiredIdentity } = await createPromoteAndRetireRule(sb, {
            prefix: "t203a",
            failCmd: "uv run app.py",
            errorPrefix: "Error: widget failed",
            fixCmd: "uv sync",
          });

          sb.writeUserFile(
            "guard-corrupt.md",
            [
              "---",
              "on: tool",
              "match: command~^forbidden-op\\b",
              "do: block",
              "---",
              "Forbidden operation.",
            ].join("\n"),
          );

          const tombPath = join(sb.home, "tombstones.json");
          writeFileSync(tombPath, corruptPayload, "utf8");

          // (a) Active rules must still block on both OMP and CC when tombstones.json is corrupt.
          const omp = await startOmpDriver({
            cwd: sb.repo,
            sandbox: sb,
            newWriterId: () => "t203-omp",
          });
          await omp.prompt("hello");
          const ompBlocked = await omp.toolCall("bash", { command: "forbidden-op now" }, "c-guard");
          assertDefined(ompBlocked.result);
          assert("block" in ompBlocked.result && ompBlocked.result.block === true);
          assertContains(ompBlocked.result.reason, "user/guard-corrupt");
          await omp.toolCall("bash", { command: "uv run app.py" }, "c1");
          await omp.toolResult("bash", { command: "uv run app.py" }, "Error: widget failed (code 1)", {
            toolCallId: "c1",
            isError: true,
          });
          await omp.stop("done");
          await omp.command("status");
          await omp.command("report");
          await omp.shutdown();

          const cc = createCCDriver({ sandbox: sb, sessionId: "t203-cc" });
          assertEqual((await cc.sessionStart()).status, 0);
          assertEqual((await cc.prompt("hi")).status, 0);
          const ccBlocked = await cc.preToolUse("Bash", { command: "forbidden-op now" });
          assertEqual(ccBlocked.status, 0);
          assertEqual(
            ccBlocked.json?.hookSpecificOutput?.permissionDecision,
            "deny",
            "active rule must still block on CC when tombstones.json is corrupt",
          );
          assertEqual((await cc.stop("done")).status, 0);
          assertEqual((await cc.status()).status, 0);

          // (b) Fresh non-retired 2-session failure+fix pair is still learned, and distill/review run cleanly;
          // (c) retired rule from log verdict is never resurrected.
          await runFailAndFixEpisode(sb, "t203-fresh-1", {
            failCmd: "valid-tool check",
            errorText: "Error: valid-corrupt failed (code 1)",
            fixCmd: "valid-tool fix",
          });
          await runFailAndFixEpisode(sb, "t203-fresh-2", {
            failCmd: "valid-tool check",
            errorText: "Error: valid-corrupt failed (code 2)",
            fixCmd: "valid-tool fix",
          });

          const ompLearn = await startOmpDriver({
            cwd: sb.repo,
            sandbox: sb,
            hasUI: true,
            newWriterId: () => "t203-learn",
            select: (_title, options) => options.find((o) => /^\d+\.\s+create\b/.test(o)) ?? "done",
          });
          const beforeErrs = ompLearn.notifies.filter((n) => n.level === "error").length;
          await ompLearn.command("learn");
          assertEqual(
            ompLearn.notifies.filter((n) => n.level === "error").length,
            beforeErrs,
            `learn must not error when tombstones.json is corrupt (${corruptPayload})`,
          );
          assert(
            listLearnedFiles(sb, projKey).some((f) => readFileSync(f, "utf8").includes("valid-tool fix")),
            `fresh non-retired rule must still be learned when tombstones.json is corrupt (${corruptPayload})`,
          );
          assert(
            !listLearnedFiles(sb, projKey).some(
              (f) => ruleIdentityDigestFromFile(f).identity === retiredIdentity,
            ),
            "rule with verdict in log must not resurrect when tombstones.json is corrupt",
          );

          await ompLearn.command("distill");
          assertEqual(
            ompLearn.notifies.filter((n) => n.level === "error").length,
            beforeErrs,
            `distill must not error when tombstones.json is corrupt (${corruptPayload})`,
          );
          await ompLearn.command("review");
          assertEqual(
            ompLearn.notifies.filter((n) => n.level === "error").length,
            beforeErrs,
            `review must not error when tombstones.json is corrupt (${corruptPayload})`,
          );
          await ompLearn.shutdown();

          // (d) Attempting a new retirement (review delete) while tombstones.json is corrupt
          // must not crash the host and must not silently wipe/overwrite corrupt bytes.
          const secondRule = await createPromoteAndPrepareOutcome(sb, {
            prefix: "t203b",
            failCmd: "pnpm run beta-corrupt",
            errorPrefix: "Error: beta-corrupt failure",
            fixCmd: "pnpm install",
          });
          const reviewer = await startOmpDriver({
            cwd: sb.repo,
            sandbox: sb,
            hasUI: true,
            newWriterId: () => "t203-retire-corrupt",
            select: (_title, options) => options.find((o) => /^\d+\.\s+delete\b/.test(o)) ?? "done",
          });
          await reviewer.command("review");
          await reviewer.command("status");
          assertContains(reviewer.lastNotify() ?? "", `reflex project ${projKey}`);
          await reviewer.shutdown();

          assertEqual(
            existsSync(secondRule.targetFile),
            false,
            "review delete must complete rule deletion without crashing host",
          );
          assertEqual(
            readFileSync(tombPath, "utf8"),
            corruptPayload,
            `corrupt tombstones.json (${corruptPayload}) must not be silently wiped or overwritten`,
          );
          assert(
            !listLearnedFiles(sb, projKey).some(
              (f) => ruleIdentityDigestFromFile(f).identity === retiredIdentity,
            ),
            "retired rule must remain absent after corrupt tombstone retirement attempt",
          );
        });
      }
    },
  },

  {
    id: "E2E-ROT-T2-04",
    tier: 2,
    area: 2,
    features: ["F-LOG-ROTATION"],
    wave: "v0.2-target",
    name: "Concurrent/repeated verdict retirements deduplicate cleanly in <home>/tombstones.json while preserving distinct identities",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const resA = await createPromoteAndRetireRule(sb, {
          prefix: "t204a",
          failCmd: "uv run alpha.py",
          errorPrefix: "Error: alpha failure",
          fixCmd: "uv sync",
        });
        const resB = await createPromoteAndRetireRule(sb, {
          prefix: "t204b",
          failCmd: "pnpm run beta",
          errorPrefix: "Error: beta failure",
          fixCmd: "pnpm build",
        });

        // Trigger 16 MiB log rotation preserving existing verdict rows so <home>/tombstones.json is initialized.
        const activePath = join(sb.home, "log", `${resA.projKey}.jsonl`);
        const existingRows = readAllJsonlRows([activePath]).rows;
        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 64, { prefixRows: existingRows });
        const rotTrigger = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          newWriterId: () => "t204-rotator",
        });
        await rotTrigger.prompt("ROTATE_VERDICT_TOMBSTONE");
        await rotTrigger.shutdown();

        const tombPath = join(sb.home, "tombstones.json");
        assert(existsSync(tombPath), "expected <home>/tombstones.json to exist after retirement and rotation");
        const beforeRaw = readFileSync(tombPath, "utf8");
        const parsedBefore = JSON.parse(beforeRaw) as unknown;
        assertEqual(
          countTombstoneIdentity(parsedBefore, resA.retiredIdentity),
          1,
          `expected 1 entry for ${resA.retiredIdentity} before duplicate retirement`,
        );
        assertEqual(
          countTombstoneIdentity(parsedBefore, resB.retiredIdentity),
          1,
          `expected 1 entry for ${resB.retiredIdentity} before duplicate retirement`,
        );

        // Re-seed Rule A's active file twice and retire concurrently/repeatedly via review.
        const learnedDir = join(sb.home, "learned", resA.projKey);
        const dupContent = [
          "---",
          `on: ${resA.learnedMeta.on}`,
          `match: ${resA.learnedMeta.field}~${resA.learnedMeta.source}`,
          "do: inject",
          "state: active",
          "---",
          resA.learnedMeta.body,
        ].join("\n");
        const dupFile1 = join(learnedDir, "alpha-dup-1.md");
        const dupFile2 = join(learnedDir, "alpha-dup-2.md");
        writeFileSync(dupFile1, dupContent, "utf8");
        writeFileSync(dupFile2, dupContent, "utf8");
        trustHashes(sb.home, [sha256(dupContent)]);

        const omp1 = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          hasUI: true,
          newWriterId: () => "t204-rev-1",
          select: (_title, options) => options.find((o) => /^\d+\.\s+delete\b/.test(o)) ?? "done",
        });
        const omp2 = await startOmpDriver({
          cwd: sb.repo,
          sandbox: sb,
          hasUI: true,
          newWriterId: () => "t204-rev-2",
          select: (_title, options) => options.find((o) => /^\d+\.\s+delete\b/.test(o)) ?? "done",
        });
        await Promise.all([omp1.command("review"), omp2.command("review")]);
        await Promise.all([omp1.shutdown(), omp2.shutdown()]);

        const afterRaw = readFileSync(tombPath, "utf8");
        const parsedAfter = JSON.parse(afterRaw) as unknown;
        assertEqual(
          countTombstoneIdentity(parsedAfter, resA.retiredIdentity),
          1,
          `repeated/concurrent verdict retirements must deduplicate ${resA.retiredIdentity} in tombstones.json`,
        );
        assertEqual(
          countTombstoneIdentity(parsedAfter, resB.retiredIdentity),
          1,
          `distinct retired identity ${resB.retiredIdentity} must be preserved in tombstones.json`,
        );
        assert(!existsSync(dupFile1), "dupFile1 should be evicted after review retirement");
        assert(!existsSync(dupFile2), "dupFile2 should be evicted after review retirement");
        const { allFiles } = discoverLogSegments(sb.home, resA.projKey);
        const verdicts = readAllJsonlRows(allFiles).rows.filter((r) => r.kind === "verdict");
        assert(verdicts.length >= 3, `expected >= 3 verdict rows across logs, got ${verdicts.length}`);
      });
    },
  },

  {
    id: "E2E-ROT-T2-05",
    tier: 2,
    area: 2,
    features: ["F-LOG-ROTATION"],
    wave: "v0.2-target",
    name: "Windows CRLF log lines and partial trailing line across rotation boundary handled safely",
    async run(ctx) {
      await ctx.withSandbox(async (sb) => {
        const projKey = computeProjectKey(sb.repo);
        const activePath = join(sb.home, "log", `${projKey}.jsonl`);
        const ts = Date.parse("2026-10-01T08:00:00.000Z");

        preseedLogToExactBytes(activePath, MAX_LOG_BYTES - 96, {
          prefixRows: [{ ts, kind: "prompt", text: "CRLF_ROW_1" }],
          crlf: true,
          trailingPartial: '{"ts":1,"kind":"prompt","text":"partial-torn',
          ts,
        });

        const cc = createCCDriver({ sandbox: sb, sessionId: "rot-crlf" });
        const res = await cc.prompt("CRLF_POST_ROTATION");
        assertEqual(res.status, 0, "CRLF + partial trailing line rotation must not crash CC host");

        const { archives, allFiles } = discoverLogSegments(sb.home, projKey);
        assert(archives.length >= 1, "expected rotation after crossing 16 MiB with CRLF log");
        assert(statSync(activePath).size < MAX_LOG_BYTES);

        const { rows } = readAllJsonlRows(allFiles);
        assert(rows.some((r) => r.kind === "prompt" && r.text === "CRLF_ROW_1"));
        assert(rows.some((r) => r.kind === "prompt" && r.text === "CRLF_POST_ROTATION"));

        const omp = await startOmpDriver({ cwd: sb.repo, sandbox: sb, newWriterId: () => "rot-crlf-omp" });
        await omp.command("status");
        assertContains(omp.lastNotify() ?? "", `reflex project ${projKey}`);
        await omp.shutdown();

        const repRes = await runNodeBundle(
          ctx.repoRoot,
          "scripts/reflex-report.mjs",
          ["--home", sb.home, "--project", projKey, "--json"],
          { env: sb.env() },
        );
        assertEqual(repRes.status, 0, `reflex-report.mjs crashed on CRLF/partial rotated log: ${repRes.stderr}`);
      });
    },
  },
];
