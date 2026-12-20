import { useEffect, useState } from 'react';
import { conflictsWithPreference, type Followup } from '@insurance-crm/shared';
import { AlarmClock, CalendarClock, ChevronRight } from 'lucide-react';
import { req } from '../api.js';
import type { AssistantSession } from '../lib/assistant.js';
import { dayKey, dayOffset } from '../lib/today-date.js';
import { plannedTime, taskListUrl, taskOwners } from '../lib/task-workflow.js';
import { customerNumber } from '../lib/customer-identity.js';
import { planLabel } from '../lib/contact-plan.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import type { TodayQuery } from '../lib/useTodayQuery.js';
import './assistant-workflow.css';

export type AssistantActionsProps={
  session?:AssistantSession;
  currentId?:string;
  query:TodayQuery;
  sendText?:()=>void;
  canSend?:boolean;
  disabled:boolean;
};
export function CommitmentLinks({session}:{session:AssistantSession}){
  const [rows,setRows]=useState<Followup[]>();
  const [error,setError]=useState('');
  useEffect(()=>{
    if(session.launch)return;
    const controller=new AbortController();
    const signal=controller.signal;
    setRows(undefined);
    setError('');
    req<Followup[]>(taskListUrl+'&status=open',{signal}).then(items=>{
      if(!signal.aborted)setRows(items.filter(item=>item.status==='open'&&item.due_at)
        .sort((a,b)=>beijingTime(a.due_at).localeCompare(beijingTime(b.due_at))));
    }).catch(e=>{if(!signal.aborted)setError(e instanceof Error?e.message:'承诺读取失败')});
    return ()=>controller.abort();
  },[session.launch]);
  if(error)return <p className="today-meta" role="status">未读到承诺 · {error}</p>;
  if(!rows?.length)return null;
  const today=dayKey(new Date());
  const day=(item:Followup)=>beijingTime(item.due_at).slice(0,10);
  const late=rows.filter(item=>day(item)<today);
  const current=rows.filter(item=>day(item)===today);
  const next=rows.find(item=>day(item)>today);
  const show=(from:string,through=from)=>session.start({mode:'due',conditions:{from,through,exclude:false,address:'',action:''}});
  const first=late.length?day(late[0]):'';
  const last=first&&dayOffset(first,30)<today?dayOffset(first,30):dayOffset(today,-1);
  return <>
    {first && <button type="button" onClick={()=>show(first,last)}>
      <AlarmClock size={16}/>逾期 {late.length} 项 · 从 {first} 起核对<ChevronRight size={15}/></button>}
    {!!current.length && <button type="button" onClick={()=>show(today)}>
      <CalendarClock size={16}/>今日承诺 {current.length} 项<ChevronRight size={15}/></button>}
    {next && <button type="button" onClick={()=>show(day(next))}>
      <CalendarClock size={16}/><span>{conflictsWithPreference(next,next.phone_restriction) ? '需改跟进方式 · '+next.phone_restriction : '下次'+planLabel(next)} · {taskOwners(rows)(next)} · <span className="whitespace-nowrap">{plannedTime(next.due_at)}</span></span><ChevronRight size={15}/></button>}
  </>;
}
export function AssistantActions({session,currentId,disabled,query,sendText,canSend}:AssistantActionsProps) {
  if(!session)return null;
  const {selected,start}=session;
  const submittedText=!!sendText && (!!query.text.trim() || !!query.files?.length);
  const id=selected?.customer_id;
  const mention=query.mentions.length===1?query.mentions[0]:null;
  const person=query.mentions.length>1?null:mention??(currentId&&currentId!==id?null:selected);
  const customerId=mention?.id??(person?id:undefined);
  return <div className="assistant-tools" role="group" aria-label="展业助手">
    {currentId && query.mentions.length<2 && <button disabled={disabled} type="button" onClick={()=>start({mode:'brief',customerId:currentId})}>带入当前客户</button>}
    {person && customerId && <button type="button" disabled={disabled} onClick={()=>start({mode:'brief',customerId})}>
      {person.name} · {customerNumber(customerId)} · 摘要</button>}
    <button type="button" disabled={disabled} onClick={()=>start({mode:'search'})}>{person?'换客户':'查客户'}</button>
    <button type="button" disabled={disabled} onClick={()=>start({mode:'due'})}>未完成承诺</button>
    <button type="button" disabled={disabled || (submittedText && !canSend)}
      onClick={()=>submittedText?sendText?.():start({mode:'follow',customerId})}>
      {!submittedText && customerId && session.drafts[customerId]?'继续跟进草稿':'整理跟进'}</button>
  </div>;
}
