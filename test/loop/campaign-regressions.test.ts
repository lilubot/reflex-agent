import {test,expect,afterEach,mock} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,readdirSync,chmodSync} from 'node:fs';
import {join} from 'node:path';import {tmpdir} from 'node:os';import {pathToFileURL} from 'node:url';import {spawn} from 'node:child_process';
import * as fsReal from 'node:fs';import type {MakeDirectoryOptions,PathLike} from 'node:fs';
import {parseReflex} from '../../src/core/parse';
import {applyProposal,review,openLog,loadTrust,trustHashes} from '../../src/loop';
import {DEFAULT_CONFIG,type Reflex,type LogRow} from '../../src/types';
const roots:string[]=[];const temp=()=>{const r=mkdtempSync(join(tmpdir(),'reflex-regression-'));roots.push(r);return r;};afterEach(()=>{for(const r of roots.splice(0))rmSync(r,{recursive:true,force:true});});
const parse=(file:string):Reflex=>{const r=parseReflex(readFileSync(file,'utf8'),file,'project');if('message' in r)throw Error(r.message);return r;};
// Issue #28: on Windows a trust.lock directory still pending deletion fails mkdir with EPERM, not EEXIST.
// Pass-through wrapper unless a test arms it; kept pass-through so later files in this process are unaffected.
let lockMkdirFailure: {code: string; count: number} | null = null;
const realMkdir = fsReal.mkdirSync;
await mock.module('node:fs', () => {
  const wrapped = (path: PathLike, options?: MakeDirectoryOptions | null): void => {
    if (lockMkdirFailure && lockMkdirFailure.count > 0 && typeof path === 'string' && path.endsWith('trust.lock')) {
      lockMkdirFailure.count--;
      const err = new Error(`${lockMkdirFailure.code}: operation not permitted, mkdir '${path}'`) as NodeJS.ErrnoException;
      err.code = lockMkdirFailure.code;
      throw err;
    }
    realMkdir(path, options ?? undefined);
  };
  return {...fsReal, mkdirSync: wrapped};
});
test('epoch parser rejects malformed and duplicate metadata',()=>{const prefix='---\non: tool\nmatch: x\ndo: inject\n';for(const field of ['lifecycle: invalid','lifecycle: 11111111-1111-4111-8111-111111111111\nlifecycle: 22222222-2222-4222-8222-222222222222'])expect(parseReflex(prefix+field+'\n---\nbody','x.md','project')).toHaveProperty('message');});
test('failed trust read preserves corrupt bytes and releases its transaction lock',()=>{const root=temp();writeFileSync(join(root,'trust.json'),'not json');expect(()=>trustHashes(root,['new'])).toThrow();expect(readFileSync(join(root,'trust.json'),'utf8')).toBe('not json');expect(existsSync(join(root,'trust.lock'))).toBe(false);expect(readdirSync(root)).toEqual(['trust.json']);});
test('all capped log fields carry omission metadata',()=>{const log=openLog(temp(),'caps'),value='z'.repeat(301);log.append({ts:1,kind:'tool',tool:'bash',command:value,path:value,call:value,session:value});log.append({ts:2,kind:'fired',reflex:'r',hash:'h',event:'tool',action:'inject',shadow:false,delivered:true,snippet:value,session:value});const rows=log.read();for(const key of ['command','path','call','session'] as const)expect(rows[0]!.truncated?.[key]).toEqual({originalLength:301,omittedChars:1});expect(rows[1]!.truncated?.snippet).toEqual({originalLength:301,omittedChars:1});});
test('lifecycle round trips require fresh shadow evidence every time',()=>{
 const root=temp(),dir=join(root,'.reflex');mkdirSync(dir);const file=join(dir,'cycle.md');
 writeFileSync(file,'---\non: tool\nmatch: command~^lab-check$\ndo: inject\nstate: shadow\n---\nCheck fixture.\n');
 const rows:LogRow[]=[];const seen=new Set<string>();
 for(let cycle=0;cycle<3;cycle++){
  const shadow=parse(file);expect(seen.has(shadow.hash)).toBe(false);seen.add(shadow.hash);
  expect(review({reflexes:[shadow],rows,config:DEFAULT_CONFIG}).filter(p=>p.kind==='promote')).toHaveLength(0);
  for(let i=0;i<DEFAULT_CONFIG.promoteAfter;i++)rows.push({ts:Date.now()+i,kind:'fired',reflex:'cycle',hash:shadow.hash,event:'tool',action:'inject',shadow:true,delivered:false,snippet:'lab-check'});
  const p=review({reflexes:[shadow],rows,config:DEFAULT_CONFIG}).find(p=>p.kind==='promote');expect(p).toBeDefined();
  expect(applyProposal(p!,{root}).status).toBe('applied');const active=parse(file);
  expect(applyProposal({kind:'demote',path:file,reflex:active,reason:'regression cycle'},{root}).status).toBe('applied');
  expect(parse(file).body).toBe('Check fixture.');
 }
});
test('bounded log text explicitly records original length and omitted characters',()=>{
 const log=openLog(temp(),'truncation'),text='x'.repeat(300)+' REQUIRED-DIAGNOSTIC: typo, not dependency';
 log.append({ts:1,kind:'result',tool:'bash',error:true,text});
 const row=log.read()[0] as LogRow & {truncated?:Record<string,{originalLength:number;omittedChars:number}>};
 expect(row).toMatchObject({text:'x'.repeat(300),truncated:{text:{originalLength:text.length,omittedChars:text.length-300}}});
 log.append({ts:2,kind:'result',tool:'bash',error:false,text:'short'});expect(log.read()[1]).not.toHaveProperty('truncated');
});
test('concurrent trust writers preserve all entries and deny decisions',async()=>{
 const root=temp();writeFileSync(join(root,'trust.json'),JSON.stringify({hashes:{denied:'deny'}}));
 const moduleUrl=pathToFileURL(join(import.meta.dir,'../../src/loop/trust.ts')).href;
 const worker=join(root,'worker.ts');writeFileSync(worker,`import {trustHashes} from ${JSON.stringify(moduleUrl)};import {existsSync} from 'node:fs';while(!existsSync(process.argv[3]!))await Bun.sleep(2);for(let i=0;i<50;i++)trustHashes(process.argv[2]!,[process.argv[4]+':'+i]);`);
 const jobs=['a','b'].map(lane=>new Promise<{code:number|null;err:string}>(resolve=>{let err='';const child=spawn(process.execPath,[worker,root,join(root,'go'),lane],{stdio:['ignore','ignore','pipe'],windowsHide:true});const timer=setTimeout(()=>child.kill(),8000);child.stderr.on('data',b=>{err+=b;});child.on('close',code=>{clearTimeout(timer);resolve({code,err});});}));
 writeFileSync(join(root,'go'),'go');const results=await Promise.all(jobs);expect(results).toEqual([{code:0,err:''},{code:0,err:''}]);expect(Object.keys(loadTrust(root).hashes)).toHaveLength(101);expect(loadTrust(root).hashes.denied).toBe('deny');
},12000);
test('busy trust transaction fails bounded without modifying trusted bytes',()=>{
 const root=temp(),bytes='{"hashes":{"existing":"allow"}}',lock=join(root,'trust.lock'),owner=JSON.stringify({pid:999999,startedAt:1710000000000});
 writeFileSync(join(root,'trust.json'),bytes);mkdirSync(lock);writeFileSync(join(lock,'owner.json'),owner);
 const t0=Date.now();let message='';
 try{trustHashes(root,['new']);}catch(e){message=e instanceof Error?e.message:String(e);}
 const ms=Date.now()-t0;
 expect(ms).toBeGreaterThanOrEqual(1500);expect(ms).toBeLessThan(4500);
 expect(message.startsWith('EEXIST')).toBe(false);
 expect(message).toContain(lock);expect(message).toContain('pid 999999');expect(message).toContain('startedAt 1710000000000');
 expect(message).toContain('Inspect owner.json');expect(message).toContain('confirm no live writer');
 expect(message).toContain('remove only that lock');expect(message).toContain('retry');expect(message).toContain('docs/SPEC.md');
 expect(message).not.toMatch(/\b(stale|dead|not running)\b/);
 expect(readFileSync(join(root,'trust.json'),'utf8')).toBe(bytes);expect(existsSync(lock)).toBe(true);
 expect(readFileSync(join(lock,'owner.json'),'utf8')).toBe(owner);expect(loadTrust(root).hashes).toEqual({existing:'allow'});
},5000);
test('held trust.lock without owner metadata still names the lock and recovery',()=>{
 const root=temp(),bytes='{"hashes":{"existing":"allow"}}',lock=join(root,'trust.lock');
 writeFileSync(join(root,'trust.json'),bytes);mkdirSync(lock);
 let message='';
 try{trustHashes(root,['new']);}catch(e){message=e instanceof Error?e.message:String(e);}
 expect(message.startsWith('EEXIST')).toBe(false);expect(message).toContain(lock);expect(message).toContain('owner.json missing or unreadable');
 expect(message).toContain('docs/SPEC.md');expect(message).not.toMatch(/SyntaxError|Unexpected token/);
 expect(readFileSync(join(root,'trust.json'),'utf8')).toBe(bytes);expect(existsSync(lock)).toBe(true);expect(existsSync(join(lock,'owner.json'))).toBe(false);
},5000);
test('malformed owner.json does not mask the trust.lock timeout',()=>{
 const root=temp(),bytes='{"hashes":{"kept":"deny"}}',lock=join(root,'trust.lock'),raw='{not json';
 writeFileSync(join(root,'trust.json'),bytes);mkdirSync(lock);writeFileSync(join(lock,'owner.json'),raw);
 let caught:unknown;
 try{trustHashes(root,['new']);}catch(e){caught=e;}
 const message=caught instanceof Error?caught.message:String(caught);
 expect(caught).toBeInstanceOf(Error);expect(caught).not.toBeInstanceOf(SyntaxError);
 expect(message.startsWith('EEXIST')).toBe(false);expect(message).toContain(lock);expect(message).toContain('owner.json malformed');
 expect(message).toContain('confirm no live writer');expect(message).not.toMatch(/SyntaxError|Unexpected token/);
 expect(readFileSync(join(lock,'owner.json'),'utf8')).toBe(raw);expect(readFileSync(join(root,'trust.json'),'utf8')).toBe(bytes);
},5000);
test('partial owner.json names only recorded fields and a live pid is not treated as stale',()=>{
 const root=temp(),lock=join(root,'trust.lock'),owner=JSON.stringify({pid:process.pid});
 writeFileSync(join(root,'trust.json'),'{"hashes":{"existing":"allow"}}');mkdirSync(lock);writeFileSync(join(lock,'owner.json'),owner);
 let message='';
 try{trustHashes(root,['new']);}catch(e){message=e instanceof Error?e.message:String(e);}
 expect(message).toContain(`pid ${process.pid}`);expect(message).not.toContain('startedAt');
 expect(message).toContain('remove only that lock');expect(message).not.toMatch(/\b(stale|dead|not running)\b/);
 expect(existsSync(lock)).toBe(true);expect(readFileSync(join(lock,'owner.json'),'utf8')).toBe(owner);
},5000);
test('non-EEXIST lock mkdir stays the filesystem error',()=>{
 if(process.platform==='win32')return; // chmod does not deny the owner; not a native Windows result
 if(process.getuid?.()===0)return; // root bypasses permission bits (containerized CI runners); mkdir succeeds
 const root=temp(),bytes='{"hashes":{"existing":"allow"}}';
 writeFileSync(join(root,'trust.json'),bytes);chmodSync(root,0o555);
 try{
  const t0=Date.now();let message='';
  try{trustHashes(root,['new']);}catch(e){message=e instanceof Error?e.message:String(e);}
  expect(Date.now()-t0).toBeLessThan(500);expect(message).toContain('EACCES');expect(message).not.toContain('docs/SPEC.md');
  expect(readFileSync(join(root,'trust.json'),'utf8')).toBe(bytes);expect(existsSync(join(root,'trust.lock'))).toBe(false);
 }finally{chmodSync(root,0o755);}
});
test('transient EPERM on trust.lock mkdir is waited out and entries are preserved',()=>{
 const root=temp();writeFileSync(join(root,'trust.json'),JSON.stringify({hashes:{denied:'deny'}}));
 lockMkdirFailure={code:'EPERM',count:1};
 try{trustHashes(root,['added']);}
 finally{lockMkdirFailure=null;}
 expect(loadTrust(root).hashes).toEqual({denied:'deny',added:'allow'});expect(readdirSync(root)).toEqual(['trust.json']);
});
test('sustained EPERM on trust.lock mkdir fails bounded with lock recovery text',()=>{
 const root=temp(),lock=join(root,'trust.lock'),bytes='{"hashes":{"existing":"allow"}}';
 writeFileSync(join(root,'trust.json'),bytes);lockMkdirFailure={code:'EPERM',count:Number.POSITIVE_INFINITY};
 const t0=Date.now();let message='';
 try{try{trustHashes(root,['new']);}catch(e){message=e instanceof Error?e.message:String(e);}}
 finally{lockMkdirFailure=null;}
 const ms=Date.now()-t0;
 expect(ms).toBeGreaterThanOrEqual(1500);expect(ms).toBeLessThan(4500);
 expect(message.startsWith('EPERM')).toBe(false);expect(message).toContain(lock);expect(message).toContain('owner.json missing or unreadable');
 expect(message).toContain('docs/SPEC.md');expect(message).toContain('remove only that lock');
 expect(readFileSync(join(root,'trust.json'),'utf8')).toBe(bytes);expect(readdirSync(root)).toEqual(['trust.json']);expect(loadTrust(root).hashes).toEqual({existing:'allow'});
},5000);
test('unrelated lock mkdir error code still propagates immediately',()=>{
 const root=temp(),bytes='{"hashes":{"existing":"allow"}}';
 writeFileSync(join(root,'trust.json'),bytes);lockMkdirFailure={code:'EACCES',count:1};
 const t0=Date.now();let message='';
 try{try{trustHashes(root,['new']);}catch(e){message=e instanceof Error?e.message:String(e);}}
 finally{lockMkdirFailure=null;}
 expect(Date.now()-t0).toBeLessThan(500);expect(message).toContain('EACCES');expect(message).not.toContain('docs/SPEC.md');
 expect(readFileSync(join(root,'trust.json'),'utf8')).toBe(bytes);expect(existsSync(join(root,'trust.lock'))).toBe(false);expect(loadTrust(root).hashes).toEqual({existing:'allow'});
});
