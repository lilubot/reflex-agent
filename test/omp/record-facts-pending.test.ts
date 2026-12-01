import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionEntry } from '@oh-my-pi/pi-coding-agent';
import { createFlowRuntime, FLOW_TYPE, type FlowEvent } from '../../src/runtime/index.ts';
import { parseFlow } from '../../src/core/flow.ts';
import { DEFAULT_CONFIG, type FlowRunSnapshot } from '../../src/types.ts';
const body = '---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\nx: yes\n## work\nwhen: x=?\nact: command~^verify$\nok: => x=yes\nVerify.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n';
function harness(writer = 's') {
 const flow = parseFlow(body, join(tmpdir(), 'verify.md'), 'user'); if ('message' in flow) throw Error(flow.message);
 const rows: FlowEvent[] = []; const snapshots: {key:string;run:FlowRunSnapshot}[] = [];
 const rt = createFlowRuntime({log:r=>rows.push(r),persist:(_,d)=>snapshots.push(d as {key:string;run:FlowRunSnapshot}),notify:()=>{},config:()=>DEFAULT_CONFIG,toolCalls:()=>0,paused:()=>false,writer:()=>writer});
 rt.sync([flow]);
 return {rt, rows, snapshots};
}
test('pending restore is selected-branch and writer bound; completion restart replay is inert',()=> {
 const first=harness(); first.rt.start('prompt',{text:'go'}); first.rt.guardTool({command:'verify'},'c'); first.rt.result('c','',false,'running',{id:'bg',state:'running'});
 const entry = {type:'custom',customType:FLOW_TYPE,data:first.snapshots.at(-1)} as SessionEntry;
 const excluded=harness(); excluded.rt.restore([]); excluded.rt.asyncResult([{job:'bg',text:'ok',state:'completed'}]); expect(excluded.rows.filter(r=>r.event==='facts')).toHaveLength(0);
 const switched=harness('other'); switched.rt.restore([entry]); switched.rt.asyncResult([{job:'bg',text:'ok',state:'completed'}]); expect(switched.rows.filter(r=>r.event==='facts')).toHaveLength(0);
 const restored=harness(); restored.rt.restore([entry]); restored.rt.turn(); restored.rt.asyncResult([{job:'bg',text:'ok',state:'completed'}]); expect(restored.rows.filter(r=>r.event==='facts')).toHaveLength(1);
 const replay=harness(); replay.rt.restore([{...entry,data:restored.snapshots.at(-1)}]); replay.rt.asyncResult([{job:'bg',text:'ok',state:'completed'}]); expect(replay.rows.filter(r=>r.event==='facts')).toHaveLength(0);
});
test('32 pending jobs retain bindings and cap overflow never applies unconditional ok',()=> {
 const h=harness(); h.rt.start('prompt',{text:'go'});
 for(let i=0;i<33;i++){h.rt.guardTool({command:'verify'},`c${i}`);h.rt.result(`c${i}`,'ok',false,'running',{id:`bg${i}`,state:'running'});}
 expect(h.snapshots.at(-1)!.run.pendingJobs).toHaveLength(32); expect(h.rows.filter(r=>r.event==='facts')).toHaveLength(0); expect(h.rows.at(-1)?.reason).toBe('pending job cap');
 h.rt.asyncResult([{job:'bg32',text:'ok',state:'completed'}]);expect(h.rows.filter(r=>r.event==='facts')).toHaveLength(0);
 h.rt.asyncResult([{job:'bg0',text:'ok',state:'completed'}]);expect(h.rows.filter(r=>r.event==='facts')).toHaveLength(1);
});
test('an incomplete job rejects only itself; its batch mates still apply',()=> {
 const h=harness(); h.rt.start('prompt',{text:'go'});
 for(const i of [0,1]){h.rt.guardTool({command:'verify'},`c${i}`);h.rt.result(`c${i}`,'',false,'running',{id:`bg${i}`,state:'running'});}
 h.rt.asyncResult([{job:'bg0',text:'cut',state:'completed',incomplete:true},{job:'bg1',text:'ok',state:'completed'}]);
 expect(h.rows.filter(r=>r.event==='reject'&&r.reason==='async output incomplete').map(r=>r.job)).toEqual(['bg0']);
 expect(h.rows.filter(r=>r.event==='facts')).toHaveLength(1);
});
