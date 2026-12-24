import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,open} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
const {buildSessionHeader,checkSessionLog}=await import('@deepseek-ai/dsh-session');
const {Session}=await import('@deepseek-ai/dsh-session-store');
const {ArraySessionData}=await import('@deepseek-ai/dsh-session-data');
const makeSession=(id,events,header,inheritedEventCount)=>Session.fromData(new ArraySessionData(checkSessionLog(id,header??buildSessionHeader(id),events,inheritedEventCount,'snapshot'),undefined),{mode:events?.length?'restore':'create'});
const {sessionFormatCatalog:catalog}=await import('@deepseek-ai/dsh-session-format-catalog');
const {createUserMessage,createMessage}=await import('@deepseek-ai/dsh-llm');
const testRoot=process.env.REWIND_HOST_CODE_ROOT?resolve(process.env.REWIND_HOST_CODE_ROOT):fileURLToPath(new URL('../third-party/rewind/',import.meta.url));
const {RewindEngine}=await import(pathToFileURL(join(testRoot,'src/engine.mjs')).href);
const {appendRewindRecord,rewindRecordOf}=await import(pathToFileURL(join(testRoot,'src/rewind-records.mjs')).href);
test('built Host entry imports with the installed SDK and packaged format resource', async () => {
  const entry = await import(pathToFileURL(resolve(testRoot, '..', '..', 'index.js')).href)
  const resolved = entry.Config['~standard'].validate({})
  assert.equal(resolved.value.rewindEnabled.get(), true)
  assert.equal(typeof entry.apply, 'function')
})

function strictRestore(s){
 const header=catalog.encodeCurrentHeader({...s.header,delegationDepth:s.header.delegationDepth??0},s.inheritedEventCount);
 const restore=catalog.createRestore(JSON.parse(JSON.stringify(header)),{recovery:'strict',validation:'current'});
 for(const e of s.snapshotEvents())restore.decodeRow(JSON.parse(JSON.stringify(catalog.encodeCurrentEvent(e))));
 const result=restore.finish();return makeSession(s.id,result.events,result.header,result.inheritedEventCount);
}
for(const mode of ['closed-turn','closed-step','open-step'])test('empty notice survives installed strict codec: '+mode,()=>{
 const s=makeSession('notice-'+mode);
 if(mode!=='closed-turn'){s.append('turn/start',{turn:1});s.append('step/start',{turn:1,step:1});if(mode==='closed-step')s.append('step/end',{turn:1,step:1});}
 const before=s.seq;const receipt=appendRewindRecord(s,'commit',{id:'fixture'},s.snapshotEvents());
 assert.equal(s.seq-before,mode==='closed-turn'?5:mode==='closed-step'?3:1);
 if(mode==='open-step')s.append('step/end',{turn:1,step:1});
 if(mode!=='closed-turn')s.append('turn/end',{turn:1,reason:{kind:'completed'}});
 const cold=strictRestore(s);assert.deepEqual(cold.deriveMessages(),[]);assert.equal(rewindRecordOf(cold.eventAt(receipt.seq)).id,'fixture');
});
async function fixture(t){
 const dir=await mkdtemp(join(tmpdir(),'legal-compat-'));t.after(()=>rm(dir,{recursive:true,force:true}));const cwd=join(dir,'workspace');await mkdir(cwd);
 const session=makeSession('fixture',undefined,buildSessionHeader('fixture',{cwd}));const agent={id:session.id,session,status:'idle',runMaintenance:fn=>fn()};
 const log=join(dir,'session.jsonl');
 const flush=async s=>{const rows=[catalog.encodeCurrentHeader({...s.header,delegationDepth:0},0),...s.snapshotEvents().map(e=>catalog.encodeCurrentEvent(e))];const h=await open(log,'w');try{await h.writeFile(rows.map(r=>JSON.stringify(r)).join('\n')+'\n');await h.sync();}finally{await h.close();}return true;};
 const ctx={sessions:{get:()=>session,flush,messageProjections:[]},agents:{get:()=>agent,list:()=>[agent]}};const engine=new RewindEngine(ctx,join(dir,'store'));
 agent.inbox={nextTurn:[],nextStep:[],prepend(target,m){this[target==='next-turn'?'nextTurn':'nextStep'].unshift(m);}};
 agent.steer=m=>queueMicrotask(async()=>{const turn=(session.snapshotEvents().findLast(e=>e.type==='turn/start')?.data.turn||0)+1;session.append('turn/start',{turn});await engine.preStep({agent,messages:[m],turn,step:1},()=>assert.fail('model call prohibited'));const end=session.append('turn/end',{turn,reason:{kind:'blocked'}});engine.finish(session,end);});
 return {dir,cwd,session,agent,engine,ctx,log};
}
async function user(f,text,turn){const m=createUserMessage({source:{kind:'user'},content:[{type:'text',text}]});f.session.append('turn/start',{turn});await f.engine.checkpoint(f.agent,[m]);const e=f.session.append('user/message',m,{surfaceOp:'append'});f.session.append('step/start',{turn,step:1});return e.seq;}
function finish(f,text,turn){f.session.append('assistant/message',{turn,step:1,stream:[],message:createMessage({role:'assistant',source:{kind:'model',provider:'test',model:'test'},content:[{type:'text',text}]})},{surfaceOp:'append'});f.session.append('step/end',{turn,step:1});f.session.append('turn/end',{turn,reason:{kind:'completed'}});}
test('local rewind/undo and TODO history pass installed strict codec and disk roundtrip',async t=>{
 const f=await fixture(t);await user(f,'first',1);f.session.append('todo/write',{todos:[{content:'earlier',status:'pending'}]});finish(f,'answer',1);
 const seq=await user(f,'second',2);f.session.append('todo/write',{todos:[{content:'later',status:'pending'}]});finish(f,'answer2',2);
 const plan=await f.engine.preview(f.session.id,seq);await f.engine.execute(f.session.id,plan.planId);const cold=strictRestore(f.session);
 assert.equal(cold.snapshotEvents().findLast(e=>e.type==='todo/write').data.todos[0].content,'earlier');
 const undo=await f.engine.preview(f.session.id,null,true);await f.engine.execute(f.session.id,undo.planId);const restored=strictRestore(f.session);
 assert.equal(restored.snapshotEvents().findLast(e=>e.type==='todo/write').data.todos[0].content,'later');
 assert.equal(restored.snapshotEvents().filter(e=>rewindRecordOf(e)?.type==='commit').length,2);
 assert.equal(restored.snapshotEvents().some(e=>e.type.startsWith('plugin:')),false);
});
test('durable commit notice resolves failed sidecar publication after cold restart',async t=>{
 const f=await fixture(t),file=join(f.cwd,'file');await writeFile(file,'A');const seq=await user(f,'edit',1);await f.engine.tool({agent:f.agent},()=>writeFile(file,'B'));finish(f,'done',1);
 const plan=await f.engine.preview(f.session.id,seq),save=f.engine.store.save.bind(f.engine.store);
 f.engine.store.save=async value=>{if(!value.journal)throw Error('sidecar publication interrupted');return save(value);};
 await assert.rejects(f.engine.execute(f.session.id,plan.planId),/恢复尚未完成|sidecar publication interrupted/);f.engine.store.save=save;
 const diskRows=(await readFile(f.log,'utf8')).trim().split('\n').map(x=>JSON.parse(x));const restore=catalog.createRestore(diskRows[0],{recovery:'strict',validation:'current'});for(const row of diskRows.slice(1))restore.decodeRow(row);const artifact=restore.finish();const cold=makeSession(f.session.id,artifact.events,artifact.header);
 const before=cold.seq;await f.engine.recover(cold,await f.engine.store.load(cold.id));assert.equal(cold.seq,before);assert.equal((await f.engine.store.load(cold.id)).journal,null);assert.equal(await readFile(file,'utf8'),'A');assert.equal(cold.deriveMessages().length,0);
});
test('sidecar backup gap survives restart and disables file restore',async t=>{
 const f=await fixture(t),file=join(f.cwd,'file');await writeFile(file,'A');const seq=await user(f,'edit',1),root=f.engine.root.bind(f.engine);
 f.engine.root=async()=>{throw Error('root unavailable');};await f.engine.tool({agent:f.agent},()=>writeFile(file,'B'));f.engine.root=root;finish(f,'done',1);
 const engine=new RewindEngine(f.ctx,f.engine.store.root);const plan=await engine.preview(f.session.id,seq);assert.equal(plan.files.length,0);assert.match(plan.warnings.join(' '),/root unavailable/);assert.equal(plan.canApply,true);assert.equal(await readFile(file,'utf8'),'B');
});
test('sidecar gap publication failure prevents an unprotected tool',async t=>{
 const f=await fixture(t);f.engine.root=async()=>{throw Error('root unavailable');};f.engine.store.save=async()=>{throw Error('gap persistence unavailable');};let calls=0;
 await assert.rejects(f.engine.tool({agent:f.agent},()=>++calls),/gap persistence unavailable/);assert.equal(calls,0);
});
test('Host routes use WebServer auth: required and owner peer without removed connection.requestRejection',async t=>{
 const {Context}=await import('@deepseek-ai/cordis');
 const {install}=await import(pathToFileURL(join(testRoot,'src/index.mjs')).href);
 const dir=await mkdtemp(join(tmpdir(),'rewind-route-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const routes=new Map();const ctx=new Context();const session=makeSession('s1');
 ctx.provide('agents',{get:()=>undefined,list:()=>[]});
 ctx.provide('sessions',{get:id=>id==='s1'?session:undefined,flush:async()=>true,messageProjections:[]});
 ctx.provide('sessionController',{});
 ctx.provide('sessionQuery',{});
 ctx.provide('connection',{admit:()=>({rejection:401})});
 ctx.provide('webServer',{register(route){routes.set(route.path,route);return ()=>routes.delete(route.path);}});
 const scope=ctx.plugin({name:'rewind-route-test',apply:s=>install(s,{storageDir:dir})});
 t.after(()=>ctx.fiber.dispose());
 await scope;
 const route=routes.get('/api/my-dsh-rewind/state');
 assert.equal(route?.auth,'required');
 async function invoke(payload,peer){
  const req=Object.assign(async function*(){yield Buffer.from(JSON.stringify(payload));}(),{method:'POST',headers:{}});
  let status,body='';const res={writableEnded:false,writeHead(code){status=code;},end(chunk=''){this.writableEnded=true;body+=chunk;},destroy(){}};
  await route.handler(req,res,peer);return {status,body};
 }
 assert.equal((await invoke({sessionId:'s1'},undefined)).status,401);
 assert.equal((await invoke({sessionId:'s1'},{principal:{kind:'viewer'}})).status,403);
 const ok=await invoke({sessionId:'s1'},{principal:{kind:'owner'}});
 assert.equal(ok.status,200,ok.body);
 assert.equal(typeof JSON.parse(ok.body).revision,'number');
});
test('cold getState skips observeSession when no rewind ranges exist and reads once ranges exist',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'rewind-cold-state-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 let calls=0;
 const ctx={
  sessions:{get:()=>undefined,flush:async()=>true,messageProjections:[]},
  agents:{get:()=>undefined,list:()=>[]},
  sessionQuery:{observeSession:async()=>{calls++;return {header:buildSessionHeader('cold-rewound'),events:[{seq:0,type:'turn/start',data:{turn:1}}],inheritedEventCount:0,[Symbol.dispose](){}};}}
 };
 const engine=new RewindEngine(ctx,join(dir,'store'));
 const clean=await engine.getState('cold-unrewound');
 assert.equal(calls,0);
 assert.deepEqual(clean.hiddenRanges,[]);
 const st=await engine.store.load('cold-rewound');
 st.hiddenRanges=[{start:0,end:0}];
 await engine.store.save(st);
 const rewound=await engine.getState('cold-rewound');
 assert.equal(calls,1);
 assert.deepEqual(rewound.hiddenTurns,[1]);
});
