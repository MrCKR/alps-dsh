import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { MODULES } from '../../shared/modules.js'
import { apply } from './host.js'
import { address, decode, fileAddress, groups, lanes, route, tree } from './model.js'

test('SCM opens native session files with nested repo paths and encoded names', () => {
  const data = { repo:'nested/project #1', path:'网页/hello %.html' }
  const url = 'dsh-resource://file/session/s%201/nested/project%20%231/%E7%BD%91%E9%A1%B5/hello%20%25.html'
  assert.equal(fileAddress('s 1', data), url)
  assert.equal(fileAddress('s 1', {...data, staged:true, commit:'abcd'}), url)
  assert.equal(fileAddress('s', {repo:'.',path:'a.txt'}),'dsh-resource://file/session/s/a.txt')
  for (const path of ['../other.html','/root','C:/other','x\\..\\other','a//b']) assert.equal(fileAddress('s',{repo:'.',path}),null)
})

test('SCM keeps partial changes in both groups and diff addresses separate per repository', () => {
  const file = { path:'目录/a#%.txt', x:'M',y:'M' }
  const parts = groups([file,{path:'b',x:'?',y:'?'},{path:'c',x:'U',y:'U',conflict:true}])
  assert.deepEqual(parts.staged,[file])
  assert.equal(parts.conflict.length,1)
  assert.equal(parts.changes.length,2)
  assert.deepEqual(tree(parts.changes).dirs.get('目录').files,[file])
  const target = {repo:'nested',path:file.path,staged:true}
  assert.equal(decode(address(target)).path,file.path)
  assert.notEqual(address(target),address({...target,repo:'.'}))
  assert.notEqual(address(target),address({...target,staged:false}))
  assert.equal(decode('dsh-resource://file/a'),null)
})
test('graph splits and rejoins lanes on a merge', () => {
  const rows = lanes([['m','a','b'],['b','root'],['a','root'],['root']].map(([hash,...parents])=>({hash,parents})))
  assert.deepEqual(rows.map(r=>r.lane),[0,1,0,0])
  assert.equal(rows[0].edges.length,2)
  assert.equal(rows[3].edges.length,1)
})
test('git sidebar registers one guide and a separate resource viewer, then releases both', async () => {
  const definition = MODULES.find(m=>m.id==='gitSidebar')
  assert.equal(definition.runtime,'both')
  assert.equal(definition.defaultEnabled,true)
  const bundle = await build({entryPoints:[fileURLToPath(new URL('./client.jsx',import.meta.url))],format:'cjs',bundle:true,write:false,loader:{'.css':'text'},external:['react']})
  const module = {exports:{}}
  new Function('module','require',bundle.outputFiles[0].text)(module,()=>({}))
  const cleanup=[], types=new Map(), slots=new Map()
  module.exports.apply({effect:f=>cleanup.push(f()),locale:{register:()=>()=>{},bind:()=>key=>key},
    sidebarRightTabs:{register:d=>{types.set(d.id,d);return ()=>types.delete(d.id)}},
    slots:{inject:(_,f)=>f(),register:(d,c)=>{slots.set(d.key,c);return ()=>slots.delete(d.key)}}})
  assert.deepEqual([...types.keys()],[...slots.keys()])
  const [page,diff]=types.values()
  assert.equal(page.guide.length,1)
  assert.equal(diff.canOpen(address({repo:'.',path:'file'})),true)
  assert.equal(diff.canOpen('dsh-resource://file/other'),false)
  cleanup.reverse().forEach(f=>f())
  assert.equal(types.size+slots.size,0)
})
test('git route checks local origin, session directory, write mode, confirmation and disposal', async t => {
  const cwd = await mkdtemp(join(tmpdir(),'alps-scm-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const cleanup=[]
  let endpoint,mode='read-only'
  apply({effect:f=>cleanup.push(f()),inject(){},connection:{fetch:{register(d){endpoint=d;return ()=>{endpoint=null}}}},
    sessionController:{resolveAgent:async()=>({agent:{session:{header:{cwd}}}})},sandboxPolicy:{resolve:()=>({mode})}})
  const send = (op, path=cwd, origin='http://localhost')=>endpoint.fetch(new Request('http://localhost'+route,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({sessionId:'s',cwd:path,operation:{op}})}))
  assert.equal(endpoint.path,route)
  assert.equal((await send('discover')).status,200)
  assert.equal((await send('discover',cwd,'http://example.org')).status,400)
  assert.equal((await send('discover','wrong')).status,400)
  assert.equal((await send('init')).status,400)
  mode='workspace-write'
  assert.equal((await send('init')).status,200)
  assert.equal((await (await send('discard')).json()).error,'Confirmation required')
  cleanup.forEach(f=>f())
  assert.equal(endpoint,null)
})
