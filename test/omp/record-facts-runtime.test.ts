import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FlowEvent } from '../../src/runtime/index.ts';
import type { FlowRunSnapshot } from '../../src/types.ts';
import { createFlowRuntime, FLOW_TYPE } from '../../src/runtime/index.ts';
import { inspectFlow, parseFlow } from '../../src/core/flow.ts';
import { DEFAULT_CONFIG } from '../../src/types.ts';

test('background verify settles batch but applies success exactly once at completion', () => {
 const parsed = parseFlow('---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\nx: yes\n## verify\nwhen: x=?\nact: command~^verify$\nok: => x=yes\nVerify.\n## fin\nwhen: x=yes\nterminal: done\nDone.\n', join(tmpdir(), 'verify.md'), 'user');
 if ('message' in parsed) throw Error(parsed.message);
 const rows: FlowEvent[] = []; const snapshots: {run:FlowRunSnapshot}[] = [];
 const rt = createFlowRuntime({ log:r=>rows.push(r), persist:(_,d)=>snapshots.push(d as {run:FlowRunSnapshot}), notify:()=>{}, config:()=>DEFAULT_CONFIG, toolCalls:()=>0, paused:()=>false, writer:()=> 'session' });
 rt.sync([parsed]); rt.start('prompt',{text:'go'}); rt.stepText(); rt.guardTool({tool:'bash',command:'verify'},'c1');
 rt.result('c1','FACT x=yes',false,'running',{id:'bg_1',state:'running'});
 expect(rt.inFlight()).toBe(false); expect(rows.filter(r=>r.event==='facts')).toHaveLength(0);
 rt.turn(); expect(snapshots.at(-1)!.run.pendingJobs!.map(p=>p.job)).toEqual(['bg_1']);
 rt.asyncResult([{job:'bg_1',text:'verified',state:'completed'}]);
 expect(rt.stepText()).toContain('fin'); expect(rows.filter(r=>r.event==='facts')).toHaveLength(1);
 rt.asyncResult([{job:'bg_1',text:'verified',state:'completed'}]); expect(rows.filter(r=>r.event==='facts')).toHaveLength(1);
});

test.each(["ok", "FACT"])("flow diagnostics retain only bound failures and clear on %s progress (#223)", (intake) => {
 const parsed = parseFlow(`---\nflow: 1\nstart: prompt go\n---\n## facts\nfrom: command~^verify$\nx: yes\ny: yes\n## verify\nwhen: x=?\nact: command~^verify$\n${intake === "ok" ? "ok: => x=yes" : "sets: x"}\nVerify.\n## finish\nwhen: x=yes, y=?\nact: command~^finish$\nok: => y=yes\nFinish.\n## done\nwhen: y=yes\nterminal: done\nDone.\n`, join(tmpdir(), "diagnostics.md"), "user");
 if ("message" in parsed) throw Error(parsed.message);
 let snapshot: FlowRunSnapshot | undefined;
 const rt = createFlowRuntime({ log() {}, persist: (_, data) => {
  const saved = data as { run: FlowRunSnapshot }; // in-process snapshot emitted by this runtime
  snapshot = saved.run;
 }, notify() {}, config: () => DEFAULT_CONFIG, toolCalls: () => 0, paused: () => false });
 rt.sync([parsed]); rt.start("prompt", { text: "go" }); rt.stepText();
 rt.guardTool({ tool: "bash", command: "verify" }, "failed");
 rt.result("failed", "verification failed", true);
 const failure = snapshot!.err;
 expect(failure).toBeDefined();
 rt.result("unbound", "unrelated error", true);
 expect(snapshot!.err).toBe(failure);
 rt.guardTool({ tool: "bash", command: "unrelated" }, "unrelated");
 rt.result("unrelated", "unrelated admitted error", true);
 expect(snapshot!.err).toBe(failure);
 rt.guardTool({ tool: "bash", command: "verify" }, "passed");
 rt.result("passed", intake === "ok" ? "verified" : "FACT x=yes", false);
 expect(snapshot!.facts.x?.v).toBe("yes");
 expect(snapshot!.err).toBeUndefined();
 rt.result("unbound-again", "later unrelated error", true);
 expect(snapshot!.err).toBeUndefined();
});

type Saved = { key: string; run: FlowRunSnapshot; stack?: { disposition: string; yieldOwner?: { owner: string }; frames: { key: string; run: FlowRunSnapshot }[] } };
function stacked(...sources: [string, string][]) {
 const flows = sources.map(([name, body]) => { const f = inspectFlow(body, join(tmpdir(), name), 'user', true); if ('message' in f) throw Error(f.message); return f.flow; });
 const rows: FlowEvent[] = []; const snapshots: Saved[] = [];
 const make = () => createFlowRuntime({ log: r => rows.push(r), persist: (_, d) => snapshots.push(d as Saved), notify() {}, config: () => DEFAULT_CONFIG, toolCalls: () => 0, paused: () => false, writer: () => 's' });
 const rt = make(); rt.sync(flows);
 return { rt, rows, snapshots, restored: (entries: Saved[]) => { const next = make(); next.sync(flows); next.restore(entries.map(data => ({ type: 'custom', customType: FLOW_TYPE, data }) as never)); return next; } };
}

test('refused out-of-turn act keeps a force-enabled yield restorable with its facts and owner', () => {
 const h = stacked(['wait.md', '---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\noutcome: done | wait\n## inspect\nwhen: outcome=?\nact: command~^tool review$\nforce: bash\nok: text~^done$ => outcome=done\nok: text~^wait$ => outcome=wait\nReview.\n## reviewed\nwhen: outcome=done\nterminal: done\nReviewed.\n## pending\nwhen: outcome=wait\nterminal: wait\nowner: alice\nAlice owns it.\n']);
 h.rt.start('prompt', { text: 'go' }); h.rt.stepText();
 h.rt.guardTool({ tool: 'bash', command: 'tool review' }, 'c1'); h.rt.result('c1', 'wait', false);
 expect(h.snapshots.at(-1)!.stack).toMatchObject({ disposition: 'Yield', yieldOwner: { owner: 'alice' } });
 expect(h.rt.guardTool({ tool: 'bash', command: 'tool review' }, 'c2')).toContain('not "inspect"');
 const saved = h.snapshots.at(-1)!;
 expect(saved.stack).toMatchObject({ disposition: 'Yield', yieldOwner: { owner: 'alice' } });
 const next = h.restored([saved]);
 expect(next.summary()).toEqual(['flow user/wait at pending — yield to alice']);
 expect(saved.run.facts.outcome?.v).toBe('wait');
});

test('async completion that pops a child persists the owning root and no detached child snapshot', () => {
 const h = stacked(
  ['director.md', '---\nflow: 1\nstart: prompt text~^go$\n---\n## facts\n## review-child\nwhen: review=?\nrun: user/review\nRun review.\n## reviewed\nwhen: review=done\nterminal: done\nReviewed.\n'],
  ['review.md', '---\nflow: 1\nstart: parent\n---\n## facts\nx: done\n## inspect\nwhen: x=?\nact: command~^tool review$\nforce: bash\nok: => x=done\nReview.\n## reviewed\nwhen: x=done\nterminal: done\nReviewed.\n']);
 h.rt.start('prompt', { text: 'go' }); h.rt.stepText();
 for (const [call, id] of [['c1', 'bg0'], ['c2', 'bg1']]) { h.rt.guardTool({ tool: 'bash', command: 'tool review' }, call); h.rt.result(call!, '', false, 'running', { id: id!, state: 'running' }); }
 h.rt.asyncResult([{ job: 'bg0', text: 'ok', state: 'completed' }]);
 expect(h.snapshots.every(s => s.key === 'user/director')).toBe(true);
 const last = h.snapshots.at(-1)!;
 expect(last.stack!.frames.map(f => f.key)).toEqual(['user/director']);
 expect(last.run.facts.review?.v).toBe('done');
 expect(JSON.stringify(last)).not.toContain('bg1');
 expect(h.restored([last]).summary()).toEqual(['flow user/director at reviewed']);
});
