import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KNOWN_HOSTS, type EvidenceArm, type EvidenceExportV1, type KnownHostName, type LogRow } from "../types";
const runtimes = new Set<string>(KNOWN_HOSTS);
import { normalizeRoot } from "../core/project";
import { readBounded } from "../core/load";
import { checkRow, parseLogFilename } from "./log";
import { outcomesByHash, type Arm } from "./outcome";
import { validateEvidence } from "./evidence-schema";

export type ExportIdentity = {host:string;key:string};
const DAY = 86400000;
const metrics = ["tokens_in","tokens_out","cost_usd","elapsed_ms"] as const;
const zeros = () => ({tokens_in:{n:0,sum:0},tokens_out:{n:0,sum:0},cost_usd:{n:0,sum:0},elapsed_ms:{n:0,sum:0}});
function wireArm(arm: Arm | undefined) {
 const usage=zeros();
 for(const metric of metrics) if(arm?.usage?.[metric]) usage[metric]={...arm.usage[metric]};
 return {n:arm?.n ?? 0,recovered:arm?.recovered ?? 0,usage};
}

const addArm = (a: EvidenceArm | null, b: EvidenceArm | null): EvidenceArm | null => a === null || b === null ? a ?? b : {
 n: a.n + b.n, recovered: a.recovered + b.recovered,
 usage: Object.fromEntries(metrics.map(m => [m, {n: a.usage[m].n + b.usage[m].n, sum: a.usage[m].sum + b.usage[m].sum}])) as EvidenceArm["usage"],
};
/** Worktrees are scored in isolation but share one hub stratum (the wire has no root); their disjoint sessions add. */
function mergeEnvelopes(a: EvidenceExportV1, b: EvidenceExportV1): EvidenceExportV1 {
 const rules = new Map(a.rules.map(r => [r.hash, r]));
 for (const r of b.rules) {
  const old = rules.get(r.hash);
  rules.set(r.hash, old ? {hash: r.hash, sessions: old.sessions + r.sessions, fires: old.fires + r.fires, delivered: old.delivered + r.delivered, treated: addArm(old.treated, r.treated), control: addArm(old.control, r.control)} : r);
 }
 return {...a, rules: [...rules.values()].sort((x, y) => x.hash < y.hash ? -1 : x.hash > y.hash ? 1 : 0)};
}

/** Explicit invocation only. Raw rows stay local; the output is built solely from counters. */
export function exportEvidence(rows: LogRow[], window:{start:number;end:number}, identity:ExportIdentity, now=Date.now(), projectKey?:string): EvidenceExportV1[] {
 if(!Number.isSafeInteger(window.start)||window.start<0||window.start%DAY!==0||window.end!==window.start+DAY||window.end>now) throw new Error("export requires a closed UTC day");
 if(!/^[0-9a-f]{64}$/.test(identity.key)||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(identity.host)) throw new Error("invalid export identity");
 for(const row of rows) {checkRow(row);if("session" in row&&row.session!==undefined&&typeof row.session!=="string")throw new Error("invalid writer session");}
 type Header=Extract<LogRow,{kind:"session"}>;
 const headers=new Map<string,Header>();
 const ambiguous=new Set<string>();
 for(const row of rows) if(row.kind==="session"&&row.session) {
  const old=headers.get(row.session);
  if(old&&(old.host!==row.host||old.project!==row.project||old.root!==row.root)) ambiguous.add(row.session);
  headers.set(row.session,row);
 }
 const selected=new Map<string,{header:Header;end:number}>();
 for(const row of rows) if(row.kind==="end") {
  const h=headers.get(row.session);
  if(!h||ambiguous.has(row.session)||!h.root||typeof h.project!=="string"||!h.host||!runtimes.has(h.host)) {
   console.warn("evidence export: excluding session with missing or ambiguous provenance");
   continue;
  }
  if(row.root!==undefined&&normalizeRoot(row.root)!==normalizeRoot(h.root)) continue;
  const old=selected.get(row.session);
  if(old&&old.end!==row.ts) throw new Error("conflicting session end timestamps");
  selected.set(row.session,{header:h,end:row.ts});
 }
 const groups=new Map<string,{header:Header;sessions:Set<string>}>();
 for(const [session,{header,end}] of selected) if(end>=window.start&&end<window.end) {
  const key=JSON.stringify([header.host,projectKey??header.project,normalizeRoot(header.root!)]);
  const group=groups.get(key)??{header,sessions:new Set<string>()};group.sessions.add(session);groups.set(key,group);
 }
 const result:EvidenceExportV1[]=[];
 for(const {header,sessions} of groups.values()) {
  const root=normalizeRoot(header.root!);
  // Cost estimates have no field in frozen v1: unknown actual price stays unmeasured.
  // Rows at or after window.end are excluded so later activity cannot rewrite a closed day; earlier history still counts.
  const context=rows.filter(row=>row.ts<window.end).map(row=>row.kind==="end"&&row.cost_basis!==undefined&&row.cost_basis!=="actual"?{...row,cost_usd:undefined}:row);
  const outcomes=outcomesByHash(context,root,undefined,sessions);
  const counters=new Map<string,{sessions:Set<string>;fires:number;delivered:number;supported:boolean}>();
  for(const row of rows) if(row.kind==="fired"&&row.session&&sessions.has(row.session)&&row.root&&normalizeRoot(row.root)===root) {
   if(!/^[0-9a-f]{64}$/.test(row.hash))throw new Error("invalid full rule hash");
   const c=counters.get(row.hash)??{sessions:new Set<string>(),fires:0,delivered:0,supported:false};
   c.sessions.add(row.session);c.fires++;if(row.delivered===true)c.delivered++;
   c.supported ||= row.event==="prompt"||(row.event==="result"||row.event==="tool")&&row.action==="inject"||row.event==="stop"&&row.action==="block";
   counters.set(row.hash,c);
  }
  if(!counters.size)continue;
  const envelope:EvidenceExportV1={schema:"reflex.evidence",version:1,host:identity.host,runtime:header.host as KnownHostName,project_key_hash:createHmac("sha256",Buffer.from(identity.key,"hex")).update(projectKey??header.project,"utf8").digest("hex"),window:{...window},rules:[...counters].sort(([a],[b])=>a.localeCompare(b)).map(([hash,c])=>({hash,sessions:c.sessions.size,fires:c.fires,delivered:c.delivered,treated:c.supported?wireArm(outcomes.get(hash)?.treated):null,control:c.supported?wireArm(outcomes.get(hash)?.control):null}))};
  if(!validateEvidence(envelope))throw new Error("invalid evidence counters");
  result.push(envelope);
 }
 const strata=new Map<string,EvidenceExportV1>();
 for(const e of result){const key=JSON.stringify([e.runtime,e.project_key_hash]);const old=strata.get(key);strata.set(key,old?mergeEnvelopes(old,e):e);}
 const merged=[...strata.values()];
 if(!merged.every(validateEvidence))throw new Error("invalid evidence counters");
 return merged.sort((a,b)=>JSON.stringify([a.runtime,a.project_key_hash]).localeCompare(JSON.stringify([b.runtime,b.project_key_hash])));
}

function loadIdentity(home:string):ExportIdentity {
 const path=join(home,"export-identity.json");
 if(!existsSync(path)) {
  mkdirSync(home,{recursive:true,mode:0o700});
  try {writeFileSync(path,JSON.stringify({host:randomUUID(),key:randomBytes(32).toString("hex")})+"\n",{flag:"wx",mode:0o600});}
  catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;}
 }
 const st=lstatSync(path);
 if(!st.isFile()||st.isSymbolicLink()||st.size>1024)throw new Error("invalid export identity file");
 chmodSync(path,0o600);
 const identity=JSON.parse(readFileSync(path,"utf8"));
 if(!identity||Object.keys(identity).sort().join(",")!=="host,key"||typeof identity.host!=="string"||typeof identity.key!=="string"||!/^[0-9a-f]{64}$/.test(identity.key)||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(identity.host))throw new Error("invalid export identity file");
 return identity;
}

/** Freeze each bounded source file once; corruption/torn final lines refuse the whole export. */
export function exportHome(home:string, day:string, now=Date.now()):EvidenceExportV1[] {
 if(!/^\d{4}-\d{2}-\d{2}$/.test(day))throw new Error("invalid UTC day");
 const start=Date.parse(day+"T00:00:00.000Z");
 if(!Number.isFinite(start)||new Date(start).toISOString().slice(0,10)!==day)throw new Error("invalid UTC day");
 if(start<0||start+DAY>now)throw new Error("export requires a closed UTC day");
 const identity=loadIdentity(home);
 const dir=join(home,"log");
 if(!existsSync(dir))return [];
 const st=lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink())throw new Error("invalid log directory");
 let bytes=0;
 const output:EvidenceExportV1[]=[];
 const groups=new Map<string,{name:string;ts:number;seq:number;rotated:boolean}[]>();
 for(const name of readdirSync(dir)) {
  const parsed=parseLogFilename(name);
  if(!parsed)continue;
  const seg={name,rotated:parsed.rotated,ts:parsed.ts??0,seq:parsed.seq??0};
  const list=groups.get(parsed.key);
  if(list)list.push(seg);else groups.set(parsed.key,[seg]);
 }
 for(const projectKey of [...groups.keys()].sort((a,b)=>a<b?-1:a>b?1:0)) {
  const segments=groups.get(projectKey)!.sort((a,b)=>a.rotated!==b.rotated?(a.rotated?-1:1):a.rotated&&(a.ts!==b.ts||a.seq!==b.seq)?(a.ts!==b.ts?a.ts-b.ts:a.seq-b.seq):(a.name<b.name?-1:a.name>b.name?1:0));
  const projectRows:LogRow[]=[];
  for(const seg of segments) {
   const path=join(dir,seg.name);const stat=lstatSync(path);
   if(!stat.isFile()||stat.isSymbolicLink()||stat.size>64*1024*1024)throw new Error("invalid or oversized log pool");
   const read=readBounded(path,Math.min(64*1024*1024,256*1024*1024-bytes));
   bytes+=read.bytes;
   if(read.err||!read.content||bytes>256*1024*1024)throw new Error("invalid or oversized log pool");
   const text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(read.content);
   if(text&&!text.endsWith("\n"))throw new Error("incomplete log pool");
   for(const l of text.split("\n")) if(l.trim()) projectRows.push(JSON.parse(l) as LogRow);
  }
  output.push(...exportEvidence(projectRows,{start,end:start+DAY},identity,now,projectKey));
 }
 const keys=new Set<string>();
 for(const e of output){const key=JSON.stringify([e.runtime,e.project_key_hash]);if(keys.has(key))throw new Error("ambiguous project strata");keys.add(key);}
 return output.sort((a,b)=>JSON.stringify([a.runtime,a.project_key_hash]).localeCompare(JSON.stringify([b.runtime,b.project_key_hash])));
}
