import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportEvidence, exportHome } from "../../src/loop/evidence";

test("offline export persists private identity and emits identical closed-day counts", () => {
 const home = mkdtempSync(join(tmpdir(), "reflex-export-"));
 try {
  mkdirSync(join(home, "log"));
  const rows = [
   {ts:1704067100000,kind:"session",project:"private-project",host:"omp",session:"private-session",root:"/private/path",active:1,shadow:0},
   {ts:1704067100001,kind:"prompt",text:"private-prompt",session:"private-session",root:"/private/path"},
   {ts:1704067100002,kind:"fired",hash:"a".repeat(64),id:"private-rule",event:"prompt",action:"inject",snippet:"private-body",delivered:true,shadow:false,session:"private-session",root:"/private/path"},
   {ts:1704067200010,kind:"end",session:"private-session",root:"/private/path"}
  ];
  writeFileSync(join(home,"log","private-project.jsonl"),rows.map(r=>JSON.stringify(r)).join("\n")+"\n");
  const first = exportHome(home,"2024-01-01");
  expect(first).toHaveLength(1);
  expect(first[0]!.rules[0]).toMatchObject({sessions:1,fires:1,delivered:1,treated:{n:1,recovered:1}});
  expect(exportHome(home,"2024-01-01")).toEqual(first);
  expect(JSON.stringify(first)).not.toContain("private-");
  if (process.platform !== "win32") expect(statSync(join(home,"export-identity.json")).mode & 0o777).toBe(0o600);
  const identity=readFileSync(join(home,"export-identity.json"),"utf8");
  expect(identity).not.toContain("private-project");
  writeFileSync(join(home,"log","private-project.jsonl"),"{broken\n",{flag:"a"});
  expect(()=>exportHome(home,"2024-01-01")).toThrow();
 } finally {rmSync(home,{recursive:true,force:true});}
});

test("CLI refuses multi-envelope --out and writes deterministic per-group files", () => {
 const home=mkdtempSync(join(tmpdir(),"reflex-export-cli-"));
 try {
  mkdirSync(join(home,"log"));
  for(const runtime of ["omp","pi","claude-code","codex","antigravity","hermes","openclaw"]) {
   const rows=[
    {ts:1704067200000,kind:"session",session:"writer",root:"/private",project:runtime,host:runtime,active:1,shadow:0},
    {ts:1704067200001,kind:"fired",session:"writer",root:"/private",hash:"a".repeat(64),event:"prompt",action:"inject",delivered:true,shadow:false,snippet:"secret"},
    {ts:1704067200002,kind:"end",session:"writer",root:"/private",cost_usd:3,cost_basis:runtime==="omp"?"estimate":"mixed",tokens_in:4,elapsed_ms:2}
   ];
   writeFileSync(join(home,"log",runtime+".jsonl"),rows.map(r=>JSON.stringify(r)).join("\n")+"\n");
  }
  const run=(...args:string[])=>Bun.spawnSync(["bun","scripts/export-evidence.ts","--home",home,"--day","2024-01-01",...args]);
  expect(run("--out",join(home,"single.json")).exitCode).toBe(1);
  const dir=join(home,"exports");
  expect(run("--out-dir",dir).exitCode).toBe(0);
  const exports=exportHome(home,"2024-01-01");
  expect(exports).toHaveLength(7);
  expect(exports.map(e=>e.runtime)).toEqual(["antigravity","claude-code","codex","hermes","omp","openclaw","pi"]);
  for(const envelope of exports) {
   expect(envelope.rules[0]!.treated!.usage.cost_usd).toEqual({n:0,sum:0});
   expect(envelope.rules[0]!.treated!.usage.tokens_in).toEqual({n:1,sum:4});
   const path=join(dir,`${envelope.host}-${envelope.runtime}-${envelope.project_key_hash}-2024-01-01.json`);
   const first=readFileSync(path,"utf8");
   expect(run("--out-dir",dir).exitCode).toBe(0);
   expect(readFileSync(path,"utf8")).toBe(first);
  }
 } finally {rmSync(home,{recursive:true,force:true});}
});

test("postmerge closed-day export ignores later-day delivery but keeps pre-window history", () => {
 const DAY = 86400000, start = 1704067200000, hash = "a".repeat(64);
 const identity = {host:"11111111-1111-4111-8111-111111111111",key:"b".repeat(64)};
 const session = (id:string, at:number, delivered:boolean) => [
  {ts:at,kind:"session",project:"p",host:"omp",session:id,root:"/r",active:1,shadow:0},
  {ts:at+1,kind:"fired",hash,id:"rule",event:"prompt",action:"inject",snippet:"s",delivered,shadow:!delivered,session:id,root:"/r"},
  {ts:at+2,kind:"end",session:id,root:"/r"},
 ] as never[];
 const window = {start,end:start+DAY};
 const closed = session("closed", start + 1000, false);
 const before = exportEvidence(closed, window, identity, start + 3 * DAY);
 expect(before[0]!.rules[0]!.control).toMatchObject({n:1,recovered:1});
 // a delivered fire on a LATER day, same hash, must not rewrite the closed day
 expect(exportEvidence([...closed, ...session("later", start + DAY + 1000, true)], window, identity, start + 3 * DAY)).toEqual(before);
 // delivery BEFORE the window still contaminates the window's shadow fire
 expect(exportEvidence([...session("earlier", start - DAY + 1000, true), ...closed], window, identity, start + 3 * DAY)[0]!.rules[0]!.control).toMatchObject({n:0,recovered:0});
});
