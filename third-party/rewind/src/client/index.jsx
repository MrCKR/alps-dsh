import React, {useState,useEffect,useMemo,useRef,useSyncExternalStore} from 'react';
import {createPortal} from 'react-dom';
import {Button,Modal,Tooltip} from '@deepseek-ai/dsh-client-ui-primitives';
import {decorateSlotComponent} from './slot-decoration.mjs';
import {acquireShared} from '../shared.mjs';
import {installEntryPoints} from './entry-points.mjs';
import {hiddenNode,visibleGroup} from './visibility.mjs';
export const name='dsh-undo-plugin-client';
export const inject=['slots','sessions','conversation'];
const EMPTY={revision:0,hiddenRanges:[],undoAvailable:false};
const EMPTY_NODES=new Map();
const contains=(ranges,seq)=>Number.isFinite(seq)&&ranges.some(r=>seq>=r.start&&seq<=r.end);
async function api(operation,data,raw=false,signal){const r=await fetch(`/api/my-dsh-rewind/${operation}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal});if(raw&&r.ok)return r;const value=await r.json();if(!r.ok)throw Error(value.error||'撤回操作失败');return value;}
export function install(ctx){
  const states=new Map(),listeners=new Set(),handlers=new Map();
  const update=(id,value)=>{if((states.get(id)?.revision??-1)>(value.revision??-1))return;if(JSON.stringify(states.get(id))===JSON.stringify(value))return;states.set(id,value);for(const fn of listeners)fn();};
  const subscribe=fn=>{listeners.add(fn);return()=>listeners.delete(fn);};
  installEntryPoints(ctx,{api,handlers,subscribe,states});
  const useStateOf=id=>useSyncExternalStore(subscribe,()=>states.get(id)||EMPTY);
  const load=async(id,signal)=>{try{update(id,await api('state',{sessionId:id},false,signal));}catch(error){if(signal?.aborted)return;update(id,{...(states.get(id)||EMPTY),error:error.message});}};
  const input=id=>ctx.conversation.input.for(ctx.sessions.scope(id));
  const projectionAdapter=(props,state)=>{
    const cache=new Map();
    return key=>{const value=props.useProjection(key),old=cache.get(key);if(old&&old.input===value)return old.output;let output=value;
      if(key==='turnOutline'&&Array.isArray(value))output=value.filter(t=>!state.hiddenTurns?.includes(t.turn));
      if(key==='sessionStats'&&value)output={...value,turns:Math.max(0,value.turns-(state.hiddenTurns?.length||0)),steps:Math.max(0,value.steps-(state.hiddenSteps||0))};
      cache.set(key,{input:value,output});return output;
    };
  };
  ctx.slots.inject('conversation.view',()=>decorateSlotComponent(ctx.slots,'conversation.view',()=>true,original=>{
    const Original=original.component;
    return function RewindView(props){
      const state=useStateOf(props.sessionId),hasHiddenTurns=Boolean(state.hiddenTurns?.length),hasHidden=Boolean(hasHiddenTurns||state.hiddenSteps);
      const useProjection=useMemo(()=>hasHidden?projectionAdapter(props,state):props.useProjection,[props.useProjection,state,hasHidden]);
      const useChat=useMemo(()=>{
        if(!hasHiddenTurns)return props.useChat;
        const cache=new WeakMap();
        const transform=snapshot=>({...snapshot,navigation:{...snapshot.navigation,items:()=>{const items=snapshot.navigation.items();if(!cache.has(items))cache.set(items,items.filter(t=>!state.hiddenTurns?.includes(t.turn)));return cache.get(items);}}});
        return selector=>props.useChat(snapshot=>selector(transform(snapshot)));
      },[props.useChat,state,hasHiddenTurns]);
      return <Original {...props} useProjection={useProjection} useChat={useChat}/>;
    };
  }));
  ctx.slots.inject('conversation.composer.dock',()=>decorateSlotComponent(ctx.slots,'conversation.composer.dock',()=>true,original=>{
    const Original=original.component;
    return function RewindStats(props){
      const state=useStateOf(props.sessionId),hasHidden=Boolean(state.hiddenTurns?.length||state.hiddenSteps);
      const useProjection=useMemo(()=>props.useProjection&&(hasHidden?projectionAdapter(props,state):props.useProjection),[props.useProjection,state,hasHidden]);
      return <Original {...props} {...(useProjection?{useProjection}:{})}/>;
    };
  }));
  ctx.slots.inject('conversation.chat.flow',()=>decorateSlotComponent(ctx.slots,'conversation.chat.flow',()=>true,original=>{
    const Original=original.component;
    return function RewindFlow(props){
      const state=useStateOf(props.sessionId),hasHidden=Boolean(state.hiddenRanges?.length||state.hiddenTurns?.length);
      const nodes=props.useChat(s=>hasHidden?s.nodes:EMPTY_NODES);
      const useChatGroup=useMemo(()=>hasHidden
        ?(key,selector)=>props.useChatGroup(key,group=>selector(visibleGroup(group,nodes,state)))
        :props.useChatGroup,[props.useChatGroup,hasHidden,nodes,state]);
      const entries=useMemo(()=>hasHidden?props.entries.filter(e=>e.kind!=='node'||!hiddenNode(nodes.get(e.key),state)):props.entries,[props.entries,hasHidden,nodes,state]);
      return <Original {...props} entries={entries} useChatGroup={useChatGroup}/>;
    };
  }));
  function Controls(props){
    const id=props.sessionId,state=useStateOf(id),nodesRef=useRef(EMPTY_NODES);
    props.useChat(s=>{nodesRef.current=s.nodes;return 0;});
    const [targets,setTargets]=useState([]),[dialog,setDialog]=useState(null),[plan,setPlan]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[pendingDraft,setPendingDraft]=useState(null);
    useEffect(()=>{setPendingDraft(state.pendingDraft?.draft||null);},[state.pendingDraft]);
    useEffect(()=>{
      const controller=typeof AbortController==='function'?new AbortController():null;
      void load(id,controller?.signal);
      let timer;const source=ctx.sessions.binding(id).eventSource;
      let lastSeq=source.getSnapshot().entries.at(-1)?.event?.seq??-1;
      const unsub=source.subscribe(()=>{const entries=source.getSnapshot().entries;let changed=false;for(let i=entries.length-1;i>=0;i--){const e=entries[i].event||entries[i];if(e.seq<=lastSeq)break;if(e.type==='developer/message'&&e.data?.message?.source?.kind==='my-dsh-rewind'&&e.data.message.source.rewindRecord?.type==='commit')changed=true;}lastSeq=(entries.at(-1)?.event||entries.at(-1))?.seq??lastSeq;if(changed){clearTimeout(timer);timer=setTimeout(()=>void load(id,controller?.signal),60);}});
      return()=>{controller?.abort();clearTimeout(timer);unsub();};
    },[id]);
    useEffect(()=>{
      if(typeof document==='undefined'||typeof MutationObserver!=='function')return;
      const scheduleFrame=typeof requestAnimationFrame==='function'?requestAnimationFrame:fn=>setTimeout(fn,16);
      const cancelFrame=typeof cancelAnimationFrame==='function'?cancelAnimationFrame:clearTimeout;
      const flowKindSelector='[data-chat-flow-kind="user"],[data-chat-flow-kind="steering"]';
      const rowSelector='[data-chat-anchor-key][data-chat-flow-kind="user"],[data-chat-anchor-key][data-chat-flow-kind="steering"]';
      let frameId=null,disposed=false;
      const scan=()=>{
        frameId=null;if(disposed)return;
        const roots=[...document.querySelectorAll('[data-conversation-session]')].filter(el=>el.dataset?.conversationSession===id);
        const found=[];
        for(const root of roots){
          for(const row of root.querySelectorAll(rowSelector)){
            if(row.closest('[data-conversation-session]')!==root)continue;
            const node=nodesRef.current?.get(row.dataset.chatAnchorKey),seq=node?.data?.seq??node?.anchorSeq,container=row.querySelector('[data-clock="start"]');
            if(container&&Number.isSafeInteger(seq)&&!contains(state.hiddenRanges,seq))found.push({container,seq});
          }
        }
        setTargets(old=>old.length===found.length&&old.every((x,i)=>x.container===found[i].container&&x.seq===found[i].seq)?old:found);
      };
      const queueScan=()=>{if(!disposed&&frameId===null)frameId=scheduleFrame(scan);};
      const relevant=record=>{
        if(record.type==='attributes')return true;
        const target=record.target;
        if(target?.nodeType===1){
          if(target.matches?.('[data-clock="start"]'))return true;
          const enclosingRow=target.closest?.('[data-chat-anchor-key]');
          if(enclosingRow)return Boolean(enclosingRow.matches?.(flowKindSelector));
        }
        for(const list of [record.addedNodes,record.removedNodes]){
          for(const n of list){
            if(n.nodeType===1&&(n.matches?.(flowKindSelector)||n.querySelector?.(flowKindSelector)))return true;
          }
        }
        return false;
      };
      const observer=new MutationObserver(records=>{if(frameId===null&&records.some(relevant))queueScan();});
      const contentRoots=[...document.querySelectorAll('[data-conversation-content]')];
      if(contentRoots.length){
        for(const root of contentRoots)observer.observe(root,{childList:true,subtree:true,attributes:true,attributeFilter:['data-conversation-session']});
      }else if(document.body){
        observer.observe(document.body,{childList:true,subtree:true});
      }
      queueScan();
      return()=>{disposed=true;if(frameId!==null)cancelFrame(frameId);observer.disconnect();};
    },[id,state.hiddenRanges]);
    const inspect=async(next=dialog)=>{setDialog(next);setPlan(null);setError('');setBusy(true);try{setPlan(await api(next.undo?'undo-preview':'preview',{sessionId:id,messageSeq:next.seq}));}catch(e){setError(e.message);}finally{setBusy(false);}};
    const actionsRef=useRef();actionsRef.current={inspect,blocked:()=>!!dialog||busy};
    useEffect(()=>{const handler={inspect:next=>actionsRef.current.inspect(next),blocked:()=>actionsRef.current.blocked()};handlers.set(id,handler);return()=>{if(handlers.get(id)===handler)handlers.delete(id);ctx.get('commandUi')?.dismiss('my-dsh-rewind-picker');};},[id]);
    const restore=async(draft,expectedRev)=>{
      const shell=input(id),current=shell.state.getSnapshot();
      const assertEditable=snapshot=>{if(['adjudicating','submitting','sending'].includes(snapshot.phase))throw Error('输入框正在发送，请稍后回填');};
      if(current.draftRev!==expectedRev){setPendingDraft(draft);throw Error('输入框在操作期间有新编辑，已保留草稿。可点击“回填撤回内容”重试。');}
      assertEditable(current);
      let attachments=[],missing=0;
      if(draft.attachmentIds){
        attachments=ctx.conversation.resolveDraftAttachments(draft.attachmentIds);
        missing=draft.attachmentIds.length-attachments.length;
      }else if(draft.attachments?.length){
        const files=[];
        for(const item of draft.attachments)try{const blob=await api('attachment',{sessionId:id,messageSeq:draft.seq,index:item.contentIndex},true).then(r=>r.blob());files.push(new File([blob],item.attachment?.name||`attachment-${item.contentIndex}`,{type:blob.type}));}catch{missing++;}
        attachments=ctx.conversation.createDrafts(id,files);
      }
      if(shell.state.getSnapshot().draftRev!==expectedRev){setPendingDraft(draft);throw Error('输入框已改变，撤回内容已保留待回填。');}
      assertEditable(shell.state.getSnapshot());
      shell.pruneAttachments([]);shell.setDraft(draft.text||'');
      if(!shell.addAttachments(attachments.map(a=>a.id)))throw Error('附件暂时不能回填，请重试');
      shell.persistDraft?.();
      if(missing){setPendingDraft(draft);throw Error(`对话已撤回，文字已回填；${missing} 个附件暂时不可用，可重新添加或稍后回填。`);}
      setPendingDraft(null);const receipt=states.get(id)?.pendingDraft;if(receipt)update(id,await api('ack',{sessionId:id,draftToken:receipt.id}));
    };
    const confirm=async()=>{setBusy(true);setError('');const shell=input(id),before=shell.state.getSnapshot();
      try{
        const result=await api(dialog?.undo?'undo':'apply',{sessionId:id,planId:plan.planId,messageSeq:dialog.seq,draft:{text:before.draft,attachmentIds:before.attachmentIds}});
        update(id,result.state);setPendingDraft(result.draft);setDialog(null);if(result.draft)await restore(result.draft,before.draftRev);
      }catch(e){setError(e.message);void load(id);}finally{setBusy(false);}
    };
    const action=<><span data-rewind-plus-status>{state.undoAvailable&&<Button size="sm" variant="ghost" onClick={()=>inspect({undo:true})}>撤销撤回</Button>}
      {pendingDraft&&<Button size="sm" variant="ghost" onClick={()=>{void restore(pendingDraft,input(id).state.getSnapshot().draftRev).catch(e=>setError(e.message));}}>回填撤回内容</Button>}
      {state.warning&&<span role="status" style={{fontSize:12}}>{state.warning}</span>}
      {state.error&&<Button size="sm" variant="ghost" onClick={()=>{void api('recover',{sessionId:id}).then(result=>update(id,result.state)).catch(()=>load(id));}} title={state.error}>恢复中断操作 · 重试</Button>}
      {!dialog&&error&&<span role="alert">{error}</span>}</span>
      {targets.map(({container,seq})=>createPortal(<Tooltip label="撤回到发送此消息之前" side="bottom"><button type="button" className={container.querySelector('button')?.className} aria-label="撤回" data-rewind-plus-action onClick={()=>inspect({seq})}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M9 5 4 10l5 5M4 10h10a6 6 0 0 1 0 12" transform="translate(0 -2)"/></svg></button></Tooltip>,container,`${id}:${seq}`))}
      <Modal open={!!dialog} title={dialog?.undo?'确定撤销上次撤回？':'确定撤回到这条消息之前？'} closeLabel="取消" onClose={()=>{if(!busy)setDialog(null);}} footer={<><Button variant="ghost" disabled={busy} onClick={()=>setDialog(null)}>取消</Button><Button variant="primary" disabled={busy||!plan?.canApply} onClick={confirm}>{busy?'处理中…':dialog?.undo?'确认恢复':'确认撤回'}</Button></>}>
        {plan?.reason&&<p role="alert">{plan.reason}</p>}
        {plan&&!plan.canApply&&<Button disabled={busy} onClick={()=>inspect()}>重新检查</Button>}
        {error&&<p role="alert">{error}</p>}
      </Modal></>;
    return action;
  }
  ctx.slots.register({name:'conversation.session.header.actions',id:'my-dsh-rewind-controls',order:95},props=><Controls key={props.sessionId} {...props}/>);
}
export const apply=ctx=>acquireShared(ctx,'client',{name,inject,apply:install});
