import { expect, test } from "bun:test";
import { checkRow } from "../../src/loop/log";
import { bindingOf, createWorkTracker, WORK_KINDS } from "../../src/loop/work";
import type { LogRow } from "../../src/types";

const PATTERN = String.raw`\b(?<thread>thr_[A-Za-z0-9][A-Za-z0-9_-]{7,63})(?:/(?<task>[A-Za-z0-9][A-Za-z0-9._-]{0,63}))?`;
const fields = (row: LogRow) => ({ thread: (row as { thread?: string }).thread, task: (row as { task?: string }).task });

test("the tracker owns thread/task: a re-stamped row never keeps a stale task beside a new thread", () => {
 // harvest backfill re-stamps rows that may already carry fields; the result must reflect the binding alone
 const t = createWorkTracker(PATTERN);
 const prompt = { ts: 1, kind: "prompt", text: "thr_bbbbbbbb", thread: "thr_aaaaaaaa", task: "k1" } as LogRow;
 expect(fields(t.stamp("s1", prompt))).toEqual({ thread: "thr_bbbbbbbb", task: undefined });
 expect("task" in t.stamp("s1", { ts: 2, kind: "tool", tool: "bash", task: "k1" } as LogRow)).toBe(false);
});

test("an unbound writer strips fields a row already carried", () => {
 const t = createWorkTracker(PATTERN);
 const row = { ts: 1, kind: "tool", tool: "bash", thread: "thr_aaaaaaaa", task: "k1" } as LogRow;
 expect(fields(t.stamp("s1", row))).toEqual({ thread: undefined, task: undefined });
});

test("bindingOf: a valid record copies to a binding; anything invalid is dropped whole, never degraded", () => {
 const journalRecord: Record<string, unknown> = { pattern: "x", thread: "thr_aaaaaaaa", task: "k1" }; // as the hook journals it
 expect(bindingOf(journalRecord)).toEqual({ thread: "thr_aaaaaaaa", task: "k1" });
 expect(bindingOf({ thread: "thr_aaaaaaaa" })).toEqual({ thread: "thr_aaaaaaaa" });
 expect(bindingOf({ thread: "thr_aaaaaaaa", task: 42 })).toBeUndefined(); // not a thread-only binding
 expect(bindingOf({ thread: "thr_aaaaaaaa", task: "a/b" })).toBeUndefined();
 expect(bindingOf({ thread: "-bad" })).toBeUndefined();
 expect(bindingOf({ task: "k1" })).toBeUndefined();
 expect(bindingOf({})).toBeUndefined();
});

test("restore: a valid binding for the same writer resumes until a prompt replaces it", () => {
 const t = createWorkTracker(PATTERN, { session: "s1", binding: { thread: "thr_aaaaaaaa", task: "k1" } });
 expect(t.binding()).toEqual({ thread: "thr_aaaaaaaa", task: "k1" });
 expect(fields(t.stamp("s1", { ts: 1, kind: "tool", tool: "bash" } as LogRow))).toEqual({ thread: "thr_aaaaaaaa", task: "k1" });
 t.stamp("s1", { ts: 2, kind: "prompt", text: "no id here" } as LogRow);
 expect(t.binding()).toEqual({ thread: "thr_aaaaaaaa", task: "k1" }); // a prompt that binds nothing holds
 t.stamp("s1", { ts: 3, kind: "prompt", text: "thr_bbbbbbbb" } as LogRow);
 expect(t.binding()).toEqual({ thread: "thr_bbbbbbbb" });
});

test("restore: a binding restored for another writer clears on the first stamp", () => {
 const t = createWorkTracker(PATTERN, { session: "s1", binding: { thread: "thr_aaaaaaaa" } });
 expect(fields(t.stamp("s2", { ts: 1, kind: "tool", tool: "bash" } as LogRow))).toEqual({ thread: undefined, task: undefined });
 expect(t.binding()).toBeUndefined();
});

test("restore: an invalid binding, or any binding with no pattern, is ignored", () => {
 const bad = createWorkTracker(PATTERN, { session: "s1", binding: { thread: "thr_aaaaaaaa", task: 42 as unknown as string } });
 expect(bad.binding()).toBeUndefined();
 expect(fields(bad.stamp("s1", { ts: 1, kind: "tool", tool: "bash" } as LogRow))).toEqual({ thread: undefined, task: undefined });
 const off = createWorkTracker("", { session: "s1", binding: { thread: "thr_aaaaaaaa" } });
 expect(off.binding()).toBeUndefined();
});

test("flow rows are in WORK_KINDS: subagent flow rows preserve agent/parent, isolate from main workPattern, and pass checkRow", () => {
 expect(WORK_KINDS.has("flow")).toBe(true);
 const tracker = createWorkTracker(PATTERN);
 tracker.stamp("main", { ts: 1, kind: "prompt", text: "thr_aaaaaaaa/sub" } as LogRow);
 const subFlowRow: LogRow = { ts: 2, kind: "flow", flow: "user/sub-flow", hash: "abc", event: "start", session: "sub1", agent: "ChildA", parent: "MainA" };
 const stamped = tracker.stamp("sub1", subFlowRow);
 expect(stamped.thread).toBeUndefined();
 expect(stamped.task).toBeUndefined();
 expect(stamped.agent).toBe("ChildA");
 expect(stamped.parent).toBe("MainA");
 expect(() => checkRow(stamped)).not.toThrow();
});

