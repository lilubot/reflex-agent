import { describe, expect, test } from "bun:test";
import { posix, win32 } from "node:path";
import { outsideOf, parseBinding, parseSubagentBinding, validateWriteRoots } from "../../src/core/bind.ts";

describe("parseSubagentBinding with kind=<role>", () => {
 test("parses standalone kind=, combined write;flow;kind in any order, and CRLF", () => {
  expect(parseSubagentBinding("Review PR.\nreflex-bind: kind=reviewer", "/home/u", posix)).toEqual({
   flows: [],
   kind: "reviewer",
  });
  expect(parseSubagentBinding("Deploy.\r\n  REFLEX-BIND: kind=deployer ; flow=pack/ship ; write=~/out,/var/app\r\n", "/home/u", posix)).toEqual({
   write: { roots: ["/home/u/out", "/var/app"] },
   flows: [{ scope: "pack", id: "ship" }],
   kind: "deployer",
  });
  expect(parseSubagentBinding("Win.\nreflex-bind: write=C:\\Repo\\Src; kind=coder", "C:\\home\\u", win32)).toEqual({
   write: { roots: ["c:/repo/src"] },
   flows: [],
   kind: "coder",
  });
  // kind= alone leaves parseBinding undefined (writes stay unbound)
  expect(parseBinding("Review.\nreflex-bind: kind=reviewer", "/home/u", posix)).toBeUndefined();
 });

 test("fails closed across entire binding on invalid, duplicate, empty kind=, or multiple bind lines", () => {
  const invalid = { write: { roots: [] }, flows: [], invalid: true as const };
  for (const text of [
   "reflex-bind: kind=",
   "reflex-bind: kind=a/b; write=/repo/src",
   "reflex-bind: kind=../../etc; flow=user/ok",
   "reflex-bind: kind=coder; kind=reviewer",
   "reflex-bind: write=/repo/src\nreflex-bind: kind=coder",
   "reflex-bind: kind=coder; unknown=1",
  ]) {
   expect(parseSubagentBinding(text, "/home/u", posix)).toEqual(invalid);
   expect(parseBinding(text, "/home/u", posix)).toEqual({ roots: [] });
  }
 });

 test("outsideOf enforces write=none and path roots identically", () => {
  expect(outsideOf({ roots: [] }, "/repo", "/home/u", { tool: "write", targets: ["/repo/a.ts"] }, posix)).toBe("write /repo/a.ts");
  expect(outsideOf({ roots: ["/repo/src"] }, "/repo", "/home/u", { tool: "write", targets: ["src/a.ts"] }, posix)).toBeUndefined();
  expect(outsideOf({ roots: ["/repo/src"] }, "/repo", "/home/u", { tool: "write", targets: ["docs/a.md"] }, posix)).toBe("write docs/a.md");
 });

 test("validateWriteRoots accepts $ROOT children starting with two dots while rejecting parent escapes", () => {
  expect(validateWriteRoots(["$ROOT/..reports"], "/home/u", posix, "/opt/proj")).toEqual(["/opt/proj/..reports"]);
  expect(validateWriteRoots(["$ROOT/.../nested"], "/home/u", posix, "/opt/proj")).toEqual(["/opt/proj/.../nested"]);
  expect(validateWriteRoots(["$ROOT/.."], "/home/u", posix, "/opt/proj")).toBeUndefined();
  expect(validateWriteRoots(["$ROOT/../escape"], "/home/u", posix, "/opt/proj")).toBeUndefined();
  expect(validateWriteRoots(["$ROOT/a/../../escape"], "/home/u", posix, "/opt/proj")).toBeUndefined();

  expect(validateWriteRoots(["$ROOT\\..reports"], "C:\\home\\u", win32, "C:\\opt\\proj")).toEqual(["c:/opt/proj/..reports"]);
  expect(validateWriteRoots(["$ROOT/.."], "C:\\home\\u", win32, "C:\\opt\\proj")).toBeUndefined();
  expect(validateWriteRoots(["$ROOT/../escape"], "C:\\home\\u", win32, "C:\\opt\\proj")).toBeUndefined();
  expect(validateWriteRoots(["$ROOT/D:/other"], "C:\\home\\u", win32, "C:\\opt\\proj")).toBeUndefined();
 });
});
