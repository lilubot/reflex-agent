import { expect, test } from "bun:test";
import { literalArgv } from "../../src/core/source.ts";
import { inspectFlow, parseFlow } from "../../src/core/flow.ts";

const flow = (source: string, kind = "read", extra = "") => `---\nflow: 1\nstart: prompt go\n---\n## facts\nfrom: command~.*\nx: yes\n## census\nwhen: x=?\n${kind}: command~.*\nsource: ${source}\nsets: x\nRead.\n${extra}\n## done\nwhen: x=yes\nterminal: done\nDone.\n`;

test("source parses literal argv on reads only", () => {
 const r = parseFlow(flow('"/opt/seat tools/acme" seat facts'), "source.md", "user");
 expect("message" in r ? r.message : r.steps[0]!.source).toEqual({ argv: ["/opt/seat tools/acme", "seat", "facts"] });
 for (const source of ["", "n".repeat(257), "a b c d e f g h i", "acme; echo bad", "env acme", "CMD.EXE", "PowerShell", "echo FACT", "acme # comment"]) {
  expect(parseFlow(flow(source), "source.md", "user")).toHaveProperty("message");
 }
 expect(parseFlow(flow("acme", "act"), "source.md", "user")).toHaveProperty("message");
 expect(parseFlow(flow("acme\nsource: acme"), "source.md", "user")).toHaveProperty("message");
});

test("source-owned facts reject unrelated producers with E1", () => {
 for (const producer of ["act: command~.*\nsets: x", "read: command~.*\nsets: x", "act: command~.*\nok: => x=yes", "read: command~.*\nsource: other\nsets: x"]) {
  const r = inspectFlow(flow("acme", "read", `## other\nwhen: x=?\n${producer}\nOther.`), "source.md", "user");
  expect("message" in r ? r.message : r.check.errors.map(e => e.code)).toContain("E1");
 }
 const same = inspectFlow(flow("acme seat facts", "read", "## other\nwhen: x=?\nread: command~.*\nsource: acme seat facts\nsets: x\nOther."), "source.md", "user");
 expect("message" in same ? same.message : same.check.errors.map(e => e.code)).not.toContain("E1");
});

test("direct command recognizer fails closed on shell syntax", () => {
 expect(literalArgv('"/opt/seat tools/acme" seat facts --seat \'alice west\'')).toEqual(["/opt/seat tools/acme", "seat", "facts", "--seat", "alice west"]);
 for (const command of ["", "acme\necho bad", "acme\rfoo", "acme;echo bad", "acme | cat", "acme && true", "acme > out", "acme #x", "acme $HOME", "acme `id`", "acme $(id)", "acme *", "acme ~", "acme {a,b}", "X=y acme", "env acme", "sh -c acme", "/bin/bash -c acme", "CMD.EXE /c acme", "PowerShell -Command acme", "echo FACT", 'acme "plain"', "acme a\\ b", "acme\u0000", "n".repeat(20_001)]) {
  expect(literalArgv(command)).toBeUndefined();
 }
});
