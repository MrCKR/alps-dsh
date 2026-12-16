import test from 'node:test'
import assert from 'node:assert/strict'
import { webAnswer, webSession, finishWeb } from './web.ts'
import { webControl, parseCalls } from '../adapter/protocol.ts'

const neon = {id:'797f3d0293f288ad', name:'4 Neon'}
const input = {mode:'task', model:neon, text:'sample'}
function fixture(steps = []) {
  const ctrl = new AbortController()
  const state = { choices:[{mode:'chat',pressed:true},{mode:'task',pressed:false}], path:'/app', visible:true,
    model:'Neon', options:[], draft:'', queries:0, responses:0, answer:'', busy:false, completed:false }
  const actions = []
  const page = {
    getActivePage:()=> 'owned',
    async evaluate() {
      if (state.queries && steps.length) Object.assign(state,steps.shift())
      return structuredClone(state)
    },
    async click(selector) {
      actions.push(selector)
      if (selector.includes('aria-pressed')) for(const choice of state.choices) choice.pressed=!choice.pressed
      if (selector.includes('input-area-switch')) state.options=[{id:neon.id,selected:true,disabled:false}]
      return {match_level:'exact'}
    },
    async fillText(_,text) {
      state.draft=text
      state.focused=true
      return {verified:true,match_level:'exact'}
    },
    async pressKey(key) {
      actions.push(key)
      if(key==='Escape') state.options=[]
      if(key==='Enter') Object.assign(state,{queries:1,responses:1,busy:true,canStop:true,draft:'',path:'/app/new'})
    },
  }
  return {state,steps,actions,ctrl,page,session:webSession(page,'test',ctrl.signal,'owned')}
}

test('Spark requires the completed card and only hands off the final single answer', async () => {
  const f=fixture([{answer:'intermediate',busy:false},{answer:'duplicate',queries:2,responses:2,completed:true},
    {queries:1,responses:1,answer:'final',completed:true}])
  assert.equal(await webAnswer(f.session,input),'final')
  await finishWeb(f.session)
  assert.equal(f.actions.filter(a=>a==='Enter').length,1)
  assert.equal(f.session.finished,true)
})
test('web chat accepts a stable response without the Spark status',async()=>{
  const f=fixture([{answer:'part',busy:false},{answer:'finished'}])
  assert.equal(await webAnswer(f.session,{...input,mode:'chat'}),'finished')
  assert.ok(!f.actions.some(a=>a.includes('aria-pressed')))
})
test('Spark cancellation stops only an owned active response and never submits again',async()=>{
  const f=fixture([{answer:'unfinished'}])
  const original=f.page.pressKey
  f.page.pressKey=async key=>{await original(key);if(key==='Enter') f.ctrl.abort()}
  await assert.rejects(webAnswer(f.session,input),{name:'AbortError'})
  await finishWeb(f.session)
  assert.ok(f.actions.at(-1).includes('停止回答'))
  assert.equal(f.actions.filter(a=>a==='Enter').length,1)
  f.page.getActivePage=()=> 'other'
  await assert.rejects(finishWeb(f.session),{code:'STALE'})
})
test('unexpected draft, unsupported task, changed identity, missing model and truncated fill fail before submit',async()=>{
  for(const modify of [f=>{f.state.draft='saved draft'},f=>{f.state.choices.pop()},f=>{f.state.error='AUTH'},
    f=>{f.page.fillText=async()=>({verified:false,match_level:'exact'})},
    f=>{f.page.fillText=async()=>{f.state.draft='different';return {verified:true,match_level:'exact'}}}]){
    const f=fixture(); modify(f)
    await assert.rejects(webAnswer(f.session,input))
    assert.ok(!f.actions.includes('Enter'))
  }
  const f=fixture()
  await assert.rejects(webAnswer(f.session,{...input,model:{...neon,id:'0123456789abcdef'}}),{code:'STALE'})
  assert.ok(!f.actions.includes('Enter'))
})
test('web tool envelope remains strict and requires the declared schema',()=>{
  const tools=[{name:'lookup',parameters:{type:'object',required:['sku'],properties:{sku:{type:'string'}}}}]
  const line='DSHCALLS [{"id":"call1","name":"lookup","arguments":{"sku":"ABC"}}] DSHEND'
  assert.equal(parseCalls(webControl(line),tools,[])[0].arguments,'{"sku":"ABC"}')
  for(const text of [line.slice(0,-3),line.replace('"ABC"','false'),line.replace('lookup','undeclared'),line.replace('call1','id with spaces')]) {
    assert.throws(()=>parseCalls(webControl(text),tools,[]),{code:'MALFORMED_RESPONSE'})
  }
  for(const plain of ['An example: '+line,'```\n'+line+'\n```','{"name":"lookup"}']) assert.equal(webControl(plain),plain)
})
