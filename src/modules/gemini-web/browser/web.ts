import { setTimeout as wait } from 'node:timers/promises'
import { BridgeError } from './opencli.ts'
import type { Page } from './opencli.ts'
import type { BrowserCall } from './index.ts'

// All selectors below are scoped to the plugin-owned Gemini tab (Dec 2026).
// Let the web client submit its own processSession request, including the
// currently deployed Spark flags, and track the server's task card.
const picker = 'button.input-area-switch'
const editor = 'div[role=textbox][contenteditable=true]'
const segments = 'button.gem-segmented-button-action'
const item = '[role=menuitemradio][data-mode-id]'
const stop = 'button[aria-label*="停止回答"],button[aria-label*="停止生成"],button[aria-label*="停止任务"],button[aria-label^="Stop response" i],button[aria-label^="Stop generating" i],button[aria-label^="Stop task" i]'
const selectors = { picker, editor, segments, item, stop }

// Serialized by OpenCLI. Never return page HTML, unrelated history or login data.
export function webSnapshot(key: string, css: typeof selectors) {
  if (location.origin !== 'https://gemini.google.com' || window.top !== window) return { error:'STALE' }
  const verify = (window as any)[Symbol.for(key)]
  const status = typeof verify === 'function' && verify({op:'verify'})
  if (!status?.ok) return {error:status?.error || 'STALE'}
  const all = (selector:string, parent:ParentNode=document) => Array.from(parent.querySelectorAll<HTMLElement>(selector))
  const content = (node:HTMLElement | undefined) => node?.innerText?.trim() || ''
  const choices = all(css.segments).map(el => {
    const label = content(el)
    return { mode: /^(任务|任務|Tasks?|Spark)$/i.test(label) ? 'task' : /^(对话|對話|聊天|Chat|Conversation)$/i.test(label) ? 'chat' : '',
      pressed: el.getAttribute('aria-pressed') === 'true', disabled: el.matches(':disabled,[aria-disabled=true]') }
  })
  const options = all(css.item).map(el => ({id:el.dataset.modeId, selected:el.getAttribute('aria-checked')==='true', disabled:el.matches('[aria-disabled=true],:disabled')}))
  const queries = all('user-query'), responses = all('model-response')
  const root = responses.length === 1 ? responses[0] : undefined
  const labels = root ? all('[aria-label]',root).filter(n=>!n.closest('.markdown')).map(n=>n.getAttribute('aria-label')?.trim() || '') : []
  const blocks = root ? all('message-content .markdown',root).filter(e=>!e.parentElement?.closest('.markdown')) : []
  const body = blocks.length ? blocks : root ? all('.markdown',root).filter(e=>!e.parentElement?.closest('.markdown')) : []
  // Markdown rendering can strip a code fence or quote marker. Preserve the
  // example as ordinary text so it cannot become an executable tool envelope.
  const rendered = body.map(content).filter(Boolean).join('\n\n')
  const literal = /^DSHCALLS(?:\s|$)/.test(rendered) && body.some(e=>e.querySelector('pre,code,code-block,blockquote,table,ul,ol,a'))
  const answer = literal ? '```\n'+rendered+'\n```' : rendered
  if (answer.length > 4*1024*1024) return {error:'PROTOCOL'}
  const box = all(css.editor)[0]
  const busy = !!document.querySelector(css.stop + ',button[aria-label*=停止],button[aria-label^="Stop " i]')
  return { visible: document.visibilityState === 'visible', path:location.pathname,
    choices, options, model:content(all(css.picker)[0]), draft:queries.length ? '' : box?.innerText?.replace(/\r\n/g,'\n').trim(),
    focused:!!box && box.contains(document.activeElement), queries:queries.length, responses:responses.length,
    busy, canStop:all(css.stop).length===1, answer,
    completed:labels.some(s=>/^(已完成|任务已完成|任務已完成|Completed|Task completed|Done)$/i.test(s)),
    failed:labels.some(s=>/^(已取消|已停止|失败|失敗|任务失败|Failed|Task failed|Cancelled|Canceled|Stopped)$/i.test(s)),
    errorCard:!!root?.querySelector('error-card,[data-test-id="error-card"]'),
  }
}

type State = ReturnType<typeof webSnapshot>
type Session = { page:Page, key:string, signal:AbortSignal, target:string, submitted:boolean, finished:boolean, previous?:string, selected?:string }
export function webSession(page:Page, key:string, signal:AbortSignal, target:string):Session {
  return {page,key,signal,target,submitted:false,finished:false}
}
async function read(s:Session):Promise<State> {
  if (s.page.getActivePage()!==s.target) throw new BridgeError('STALE')
  const state = await s.page.evaluate(webSnapshot,s.key,selectors)
  if (s.page.getActivePage()!==s.target) throw new BridgeError('STALE')
  if (state?.error) throw new BridgeError(['AUTH','TIMEOUT','PROTOCOL','STALE','ABORTED'].includes(state.error) ? state.error : 'PROTOCOL')
  if (!state || state.failed || state.errorCard) throw new BridgeError('PROTOCOL')
  return state
}
async function click(s:Session, selector:string) {
  s.signal.throwIfAborted()
  if (s.page.getActivePage()!==s.target) throw new BridgeError('STALE')
  const response = await s.page.click(selector)
  if (!['exact','stable'].includes(response.match_level)) throw new BridgeError('PROTOCOL')
}
async function until(s:Session, ready:(v:State)=>boolean, limit=12000) {
  const end=Date.now()+limit
  do {
    s.signal.throwIfAborted()
    const v=await read(s)
    if (ready(v)) return v
    await wait(150,undefined,{signal:s.signal})
  } while (Date.now()<end)
  throw new BridgeError('TIMEOUT')
}
function labelMatch(name:string, label:string) {
  const short=name.replace(/^(?:Gemini\s+)?\d+(?:\.\d+)?\s+/i,'')
  return [name,short,...(name==='Auto'?['自动','自動']:[])].some(x=>x.toLowerCase()===label.toLowerCase())
}
function clean(v:State) {
  if (v.draft) throw new BridgeError('DRAFT')
  if (!v.visible || v.path!=='/app' || v.queries || v.responses || v.busy || v.draft!=='') throw new BridgeError('STALE')
}
async function prepare(s:Session, input:BrowserCall) {
  const {mode,model}=input
  if (!/^[a-f0-9]{16}$/i.test(model.id) || !['chat','task'].includes(mode!)) throw new BridgeError('PROTOCOL')
  let v=await until(s,v=>!!v.model && v.choices.length>0 && v.draft!==undefined && !!v.visible)
  clean(v)
  const index=v.choices.findIndex(x=>x.mode===mode&&!x.disabled)
  if(index<0 || v.choices.filter(x=>x.mode===mode).length!==1) throw new BridgeError('PROTOCOL')
  if(!v.choices[index].pressed) {
    if(v.choices.filter(c=>!c.pressed).length!==1) throw new BridgeError('PROTOCOL')
    await click(s,`${segments}[aria-pressed="false"]`)
    v=await until(s,x=>x.choices.some(c=>c.mode===mode&&c.pressed))
    clean(v)
  }
  await click(s,picker)
  v=await until(s,v=>v.options.length>0)
  clean(v)
  const choices=v.options.filter(x=>x.id===model.id&&!x.disabled)
  if(choices.length!==1) throw new BridgeError('STALE')
  if(choices[0].selected) await s.page.pressKey('Escape')
  else {
    const old=v.options.find(x=>x.selected)?.id
    if(!old||!/^([a-f0-9]{16})$/i.test(old)) throw new BridgeError('STALE')
    s.previous=old
    s.selected=model.id
    await click(s,`${item}[data-mode-id="${model.id}"]`)
  }
  v=await until(s,x=>!x.options.length&&labelMatch(model.name,x.model))
  clean(v)
  if(!v.choices.some(x=>x.mode===mode&&x.pressed)) throw new BridgeError('STALE')
  s.signal.throwIfAborted()
  const text=input.text.trim().replace(/\r\n/g,'\n')
  const filled=await s.page.fillText(editor,text)
  if(!filled.verified||!['stable','exact'].includes(filled.match_level)) throw new BridgeError('PROTOCOL')
  v=await read(s)
  if(v.draft!==text || !v.focused || !v.visible || v.queries || v.responses || v.busy || v.path!=='/app' ||
    !labelMatch(model.name,v.model)||!v.choices.some(x=>x.mode===mode&&x.pressed)) throw new BridgeError('STALE')
  s.signal.throwIfAborted()
  // A lost acknowledgement is ambiguous. Never send a second Enter.
  s.submitted=true
  await s.page.pressKey('Enter')
}

export async function webAnswer(s:Session,input:BrowserCall) {
  await prepare(s,input)
  const receiptDeadline=Date.now()+20000
  const task=input.mode==='task'
  let accepted=false, candidate='', stableSince=0
  for (;;) {
    s.signal.throwIfAborted()
    const v=await read(s)
    if (v.queries) accepted=true
    if (!accepted && Date.now()>=receiptDeadline) throw new BridgeError('TIMEOUT')
    // Spark can briefly render two copies while replacing its pending card.
    // Don't extract a tool request, summary or partial answer from that transition.
    if (accepted && v.queries===1 && v.responses===1 && v.answer && !v.busy && (!task || v.completed)) {
      if(candidate!==v.answer) { candidate=v.answer; stableSince=Date.now() }
      else if(Date.now()-stableSince>=(task?550:2500)) {
        s.signal.throwIfAborted()
        s.finished=true
        return candidate
      }
    } else candidate=''
    await wait(300,undefined,{signal:s.signal})
  }
}

export async function finishWeb(s:Session) {
  if (!s.submitted && !s.previous) return
  const v=await read(s)
  if (s.submitted && !s.finished && v.canStop && v.queries===1 && !v.completed) await s.page.click(stop)
  if (!s.previous || !v.visible || v.busy || !v.model) return
  // Don't override a later change made by the user.
  await s.page.click(picker)
  const menu=await read(s)
  if(menu.options.some(x=>x.selected&&x.id===s.selected)&&menu.options.some(x=>!x.disabled&&x.id===s.previous)) {
    await s.page.click(`${item}[data-mode-id="${s.previous}"]`)
  }
}
