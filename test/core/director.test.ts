import { describe, expect, test } from "bun:test";
import * as core from "../../src/core/flow.ts";
import type { Flow } from "../../src/types.ts";

const file = (start: string, facts: string, steps: string) => `---\nflow: 1\nstart: ${start}\n---\n## facts\n${facts}\n${steps}`;
const child = file("parent", "x: yes", "## work\nwhen: x=?\nact: command~^tool work$\nforce: bash\nok: => x=yes\nWork.\n## fin\nwhen: x=yes\nterminal: done\nDone.");
const root = file("prompt go", "", "## invoke\nwhen: child=?\nrun: user/child\nRun.\n## fin\nwhen: child=done\nterminal: done\nDone.");
function parse(content: string, id: string): Flow {
 const r = core.inspectFlow(content, `${id}.md`, "user", true);
 if ("message" in r) throw new Error(r.message);
 return r.flow;
}
function check(a = root, b = child) {
 return core.checkFlowInventory([parse(a, "root"), parse(b, "child")], ["user/root"]).get("user/root")!;
}

describe("Director grammar and inventory checking", () => {
 test("implicit return facts, parent starts and force names parse without authored facts", () => {
  const flow = parse(root, "root");
  expect(flow.returns).toEqual([{ fact: "child", child: "user/child" }]);
  expect(flow.facts).toEqual([{ name: "child", values: ["done", "wait", "user"] }]);
  expect(flow.free).toEqual([]);
  expect(parse(child, "child").start).toEqual({ event: "parent" });
  expect(parse(child, "child").steps[0]!.forceTool).toBe("bash");
 });
 test("checked push and real return are reachable with exact transition counts", () => {
  const r = check();
  expect(r.errors).toEqual([]);
  expect(r.reachable).toBe(4);
  expect(r.transitions).toBe(4);
 });
 test("a root file alone cannot guess a child", () => {
  const r = core.parseFlow(root, "root.md", "user");
  expect("message" in r && r.message).toContain("user/child");
 });
 test("E6 shortest self-cycle precedes depth and reachability exploration", () => {
  const a = parse(root.replaceAll("user/child", "user/root").replaceAll("child=", "root="), "root");
  const r = core.checkFlowInventory([a]).get("user/root")!;
  expect(r.errors.map(e => e.code)).toEqual(["E6"]);
  expect(r.errors[0]!.message).toContain("user/root#invoke");
  expect(r.reachable).toBe(0);
 });
 test("E7 replaces E3 for impossible outcome branches", () => {
  const r = check(root + "\n## waiting\nwhen: child=wait|user\nterminal: user\nowner: user\nAsk.");
  expect(r.errors.map(e => e.code)).toEqual(["E7"]);
  expect(r.errors[0]!.message).toContain("wait|user");
 });
 test("an alternative guard needs only one real child outcome", () => {
  expect(check(root.replace("child=done", "child=done|wait")).errors).toEqual([]);
 });
 test("E7 evaluates negated guards against real terminal outcomes, not unknown", () => {
  const r = check(root + "\n## waiting\nwhen: child!=done\nterminal: user\nowner: user\nAsk.");
  expect(r.errors.map(e => e.code)).toEqual(["E7"]);
 });
 test("unreachable child terminal is E7 with callsite", () => {
  const r = check(root, child + "\n## hidden\nwhen: x=yes\nterminal: wait\nowner: alice\nWait.");
  expect(r.errors.map(e => e.code)).toEqual(["E7"]);
  expect(r.errors[0]!.message).toContain("user/root#invoke");
 });
 test("missing child, wrong scope and non-parent child are E1", () => {
  expect(check(root.replace("user/child", "project/child")).errors[0]!.code).toBe("E1");
  expect(check(root, child.replace("start: parent", "start: prompt go")).errors[0]!.code).toBe("E1");
 });
 test("wait may route to a corrective act rather than host stop", () => {
  const a = file("prompt go", "fixed: yes", "## invoke\nwhen: child=?\nrun: user/child\nRun.\n## repair\nwhen: child=wait, fixed=?\nact: command~^tool repair$\nok: => fixed=yes\nRepair.\n## fin\nwhen: child=done|wait, fixed=yes\nterminal: done\nDone.");
  const b = child.replace("terminal: done", "terminal: wait\nowner: alice");
  // A done child is impossible here; wait resumes a real corrective parent act.
  expect(check(a, b).errors).toEqual([]);
 });
 test("stack wait/user owner is required; legacy singleton owner remains optional", () => {
  expect(check(root, child.replace("terminal: done", "terminal: wait")).errors[0]!.code).toBe("E1");
  expect("message" in core.parseFlow(child.replace("start: parent", "start: prompt go").replace("terminal: done", "terminal: wait"), "old.md", "user")).toBe(false);
 });
 test.each([
  root.replace("## facts\n", "## facts\nchild: done\n"),
  root.replace("run: user/child", "run: child"),
  root.replace("run: user/child", "run: user/child\nact: tool~bash"),
  root.replace("when: child=?", "when: child!=done"),
  root.replace("run: user/child", "run: user/child\nowner: alice"),
  child.replace("force: bash", "force: bash args"),
  child.replace("terminal: done", "terminal: done\nowner: alice"),
  root.replace("run: user/child", "run: user/child\nforce: bash"),
 ])("structural E1 rejects illegal declarations %#", content => {
  expect("message" in core.inspectFlow(content, "bad.md", "user", true)).toBe(true);
 });
 test("return facts cannot be assigned through ok, fail or sets", () => {
  const content = root + "\n## forgery\nwhen: child=wait|user\nact: tool~bash\nok: => child=done\nForgery.";
  expect("message" in core.inspectFlow(content, "bad.md", "user", true)).toBe(true);
 });
 test("grandchildren fail depth before state exploration", () => {
  const b = root.replace("start: prompt go", "start: parent").replaceAll("user/child", "user/grand").replaceAll("child=", "grand=");
  const r = core.checkFlowInventory([parse(root, "root"), parse(b, "child"), parse(child, "grand")], ["user/root"]).get("user/root")!;
  expect(r.errors[0]!.code).toBe("E1");
  expect(r.errors[0]!.message).toContain("depth");
  expect(r.reachable).toBe(0);
 });
 test("E6 chooses the shortest cycle deterministically", () => {
  const a = parse(root.replaceAll("child", "b"), "a");
  const b = parse(root.replace("start: prompt go", "start: parent").replaceAll("child", "c"), "b");
  const c = parse(root.replace("start: prompt go", "start: parent").replaceAll("child", "c"), "c");
  const r = core.checkFlowInventory([c, a, b], ["user/a"]).get("user/a")!;
  expect(r.errors.map(e => e.code)).toEqual(["E6"]);
  expect(r.errors[0]!.message).toBe("user/a: push cycle user/c#invoke → user/c");
 });
 test("TTL ages suspended ordinary facts without expiring return control facts", () => {
  const a = file("prompt go", "ready: yes", "## prepare\nwhen: ready=?, child=?\nact: command~^tool prepare$\nok: => ready=yes\nPrepare.\n## invoke\nwhen: ready=yes, child=?\nrun: user/child\nRun.\n## repair\nwhen: ready=?, child=done\nact: command~^tool prepare$\nok: => ready=yes\nRefresh.\n## fin\nwhen: ready=yes, child=done\nterminal: done\nDone.").replace("start: prompt go", "start: prompt go\nttl: 1t");
  const r = check(a);
  expect(r.errors).toEqual([]);
  expect(r.perStep["user/root#repair"]).toBeGreaterThan(0);
 });
 test("E2, E4 and E5 retain stack path counterexamples", () => {
  expect(check(root, child.replace("when: x=yes", "when: x=?")).errors.some(e => e.code === "E2" && e.message.includes("push user/child"))).toBe(true);
  expect(check(root, child.replace("x: yes", "x: yes\ny: loop").replace("ok: => x=yes", "ok: => y=loop")).errors.some(e => e.code === "E4" && e.message.includes("user/root"))).toBe(true);
  expect(check(root, child + "\n## never\nfin when x=yes").errors.some(e => e.code === "E5" && e.message.includes("push user/child"))).toBe(true);
 });
 test("implicit facts count toward the existing 16 fact and local space caps", () => {
  const tooMany = root.replace("## facts\n", "## facts\n" + Array.from({ length: 16 }, (_, i) => `f${i}: yes`).join("\n") + "\n");
  expect("message" in core.inspectFlow(tooMany, "a.md", "user", true)).toBe(true);
  const tooWide = root.replace("## facts\n", "## facts\n" + Array.from({ length: 9 }, (_, i) => `f${i}: a|b|c`).join("\n") + "\n");
  expect("message" in core.inspectFlow(tooWide, "a.md", "user", true)).toBe(true);
 });
 test("resolved definition cap rejects before partial state exploration", () => {
  const flows = Array.from({ length: 33 }, (_, i) => parse(file("parent", "", `## invoke\nwhen: f${i + 1}=?\nrun: user/f${i + 1}\nRun.\n## fin\nwhen: f${i + 1}=done\nterminal: done\nDone.`), `f${i}`));
  const r = core.checkFlowInventory(flows, ["user/f0"]).get("user/f0")!;
  expect(r.errors[0]!.code).toBe("E1");
  expect(r.errors[0]!.message).toContain("32 resolved flow definitions");
  expect(r.reachable).toBe(0);
 });
 test("reachable-state cap checks before inserting the next stack state", () => {
  const values = Array.from({ length: 11 }, (_, i) => `v${i}`).join("|");
  const b = file("parent", "from: tool~bash\n" + Array.from({ length: 5 }, (_, i) => `f${i}: ${values}`).join("\n"), "## inspect\nwhen: f0=?\nact: tool~bash\nsets: f0,f1,f2,f3,f4\nInspect.\n## fin\nwhen: f0!=?\nterminal: done\nDone.");
  const a = file("prompt go", "mode: a|b", "## prepare\nwhen: mode=?\nact: tool~bash\nok: text~a => mode=a\nok: text~b => mode=b\nPrepare.\n## invoke\nwhen: child=?\nrun: user/child\nRun.\n## fin\nwhen: child=done\nterminal: done\nDone.");
  const r = check(a, b);
  expect(r.errors.map(e => e.code)).toEqual(["E1"]);
  expect(r.reachable).toBe(262_144);
  expect(r.transitions).toBe(262_145);
  expect(r.errors[0]!.message).toContain("reachable stack states bound 262144");
 }, 60_000);
 test.each([1, 2, 3])("all stack edge kinds share the transition cap (boundary case %i)", count => {
  const values = Array.from({ length: 15 }, (_, i) => `v${i}`).join("|");
  const facts = "from: tool~bash\nx: go\n" + Array.from({ length: 4 }, (_, i) => `f${i}: ${values}`).join("\n");
  const initial = count === 3 ? "## initial\nwhen: x=?, f0=?, f1=?, f2=?, f3=?\nact: tool~bash\nok: => x=go\nStart.\n" : "";
  const steps = `${initial}## work\nwhen: x=?\nact: tool~bash\n${Array.from({ length: Math.min(count, 2) }, (_, i) => `ok: text~r${i} => x=go`).join("\n")}\nWork.\n## fin\nwhen: x=go\nterminal: done\nDone.`;
  const r = check(root, file("parent", facts, steps));
  expect(r.reachable).toBe(131_074);
  if (count !== 2) {
   expect(r.errors).toEqual([]);
   expect(r.transitions).toBe(count === 1 ? 4_128_769 : 4_194_304);
  } else {
   expect(r.errors.map(e => e.code)).toEqual(["E1"]);
   expect(r.transitions).toBe(4_194_304);
   expect(r.errors[0]!.message).toContain("explored transitions bound 4194304");
  }
 }, 60_000);
});
