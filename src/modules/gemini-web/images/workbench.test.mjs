// Exercise the installed workbench's request/response codec without a live
// Google account. Only the image returned by the browser is a fixture.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire, registerHooks } from 'node:module'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { listenImages } from './server.ts'
import { checkReferences } from './files.ts'

const base = join(process.env.DSH_PROFILE_DIR ?? '', 'node_modules', 'dsh-image-gen')
const installed = process.env.DSH_PROFILE_DIR && existsSync(join(base,'package.json')) &&
  JSON.parse(readFileSync(join(base,'package.json'),'utf8')).version === '0.13.0'
if (process.argv[2] !== '--fixture') {
  test('dsh-image-gen 0.13.0 → local HTTP → DSH attachment → multipart edit', {
    skip: !installed || !process.env.DSH_NODE_EXECUTABLE || !process.env.DSH_INSTALL_DIR,
  }, () => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE:'1' }
    delete env.NODE_TEST_CONTEXT
    const result=spawnSync(env.DSH_NODE_EXECUTABLE,[import.meta.filename,'--fixture'],{env,stdio:'inherit',windowsHide:true,timeout:30000})
    if(result.error) throw result.error
    assert.equal(result.status,0)
  })
} else {
  const host = createRequire(join(process.env.DSH_INSTALL_DIR,'package.json'))
  const { Context } = host('@deepseek-ai/cordis')
  const { LocalAttachmentStore } = host('@deepseek-ai/dsh-attachment-local')
  const sharp = host('sharp')
  const target = pathToFileURL(join(base,'lib','index.js')).href
  // The Studio handler is internal in 0.13.0. Expose it in this isolated
  // process only. No plugin activation or access to profile credentials.
  const hook = registerHooks({
    resolve(id, context, next) {
      if(id==='@deepseek-ai/cordis' && context.parentURL===target)
        return {url:pathToFileURL(host.resolve(id)).href,shortCircuit:true}
      return next(id,context)
    },
    load(url,context,next) {
      if(url===target) return {format:'module',shortCircuit:true,source:readFileSync(new URL(url),'utf8')+'\nexport {generateFromStudio};'}
      return next(url,context)
    },
  })
  const {generateFromStudio} = await import(target)
  hook.deregister()
  const dir=mkdtempSync(join(tmpdir(),'alps-image-compat-'))
  const ctx=new Context()
  const attachments=new LocalAttachmentStore(ctx,{dshHome:dir})
  const key=randomBytes(32).toString('base64url'), model='gemini-web-image'
  const fixture=await sharp({create:{width:256,height:256,channels:3,background:'#EA9335'}}).png().toBuffer()
  const seen=[]
  const service=await listenImages({port:0,key,models:()=>[model],async run(input){
    assert.equal(input.model,model)
    assert.equal(input.images.length,seen.length)
    if(input.images.length) {
      await checkReferences(input.images)
      assert.deepEqual(Buffer.from(input.images[0].data),fixture)
    }
    seen.push(input.prompt)
    return fixture
  }})
  try {
    const baseURL=`http://127.0.0.1:${service.port}/v1`
    const provider='openai-compat',channel='test'
    const catalog=await fetch(`${baseURL}/models`,{headers:{authorization:`Bearer ${key}`}})
    assert.equal((await catalog.json()).data[0].id,model)
    const config={provider,vaultEnabled:false,vaultDir:join(dir,'vault'),openaiCompatChannels:[{id:channel,baseURL,model,editFormat:'multipart'}]}
    let attachment
    for(const mode of ['generate','edit']) {
      const input={mode,provider,channel,model,prompt:mode,ratio:'1:1',quality:'standard',...(attachment?{reference:{attachment}}:{})}
      const output=await generateFromStudio({credentials:{resolve:async()=>({value:key})},attachments},config,input,AbortSignal.timeout(5000),dir)
      assert.equal(output.failedCount,0)
      attachment=output.attachment
      assert.deepEqual(Buffer.from((await attachments.readImage(attachment)).data),fixture)
    }
    assert.deepEqual(seen,['generate','edit'])
  } finally {
    await service.close()
    await ctx.fiber.dispose()
    // The Windows attachment store makes content-addressed blobs read-only.
    for (const entry of readdirSync(dir,{recursive:true,withFileTypes:true})) {
      if (entry.isFile()) chmodSync(join(entry.parentPath,entry.name),0o600)
    }
    rmSync(dir,{recursive:true,force:true})
  }
}
