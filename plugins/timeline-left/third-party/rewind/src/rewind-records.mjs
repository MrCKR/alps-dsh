import {randomUUID} from 'node:crypto';
export const REWIND_SOURCE='my-dsh-rewind';
export function rewindRecordOf(event){
 if(event?.type?.startsWith('plugin:dsh-rewind-plus/'))return {type:event.type.slice('plugin:dsh-rewind-plus/'.length),...event.data};
 if(event?.type==='developer/message'&&event.data?.message?.source?.kind===REWIND_SOURCE){
  const r=event.data.message.source.rewindRecord;
  if(r&&['commit','recovered','backup-gap'].includes(r.type)&&typeof r.id==='string')return r;
 }
 return undefined;
}
export function appendRewindRecord(session,type,data,events){
 let turn=0,step=0,openTurn=false,openStep=false;
 for(const event of events){
  if(event.type==='turn/start'){turn=event.data.turn;step=0;openTurn=true;openStep=false;}
  if(event.type==='step/start'){step=event.data.step;openStep=true;}
  if(event.type==='step/end')openStep=false;
  if(event.type==='turn/end'){openTurn=false;openStep=false;}
 }
 const ownTurn=!openTurn,ownStep=!openStep;
 if(ownTurn){turn++;step=0;session.append('turn/start',{turn});}
 if(ownStep){step++;session.append('step/start',{turn,step});}
 const endOffset=Number(ownStep)+Number(ownTurn);
 const receipt=session.append('developer/message',{turn,step,message:{id:randomUUID(),role:'developer',source:{kind:REWIND_SOURCE,form:'notice',summary:type==='commit'?'Rewind committed':'Rewind recovered',rewindRecord:{type,...data,endOffset,controlStep:ownStep}},content:[]}},{surfaceOp:'append'});
 if(ownStep)session.append('step/end',{turn,step});
 if(ownTurn)session.append('turn/end',{turn,reason:{kind:'completed'}});
 return receipt;
}
