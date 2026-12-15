import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentBrief, AgentPlan, AgentProvider, AssistantRouteResult, FollowupInterpretation, AgentTask, AgentTool, AgentToolResults, AgentToolSchemas } from '@insurance-crm/shared';
import { req } from '../api.js';
import { beijingTime } from './campaign-workflow.js';
export function assistantRequest<T>(name:string,signal:AbortSignal,body?:unknown) {
  return req<T>('api/v1/assistant/'+name,body===undefined ? {signal} : {
    signal, method:'POST', body:JSON.stringify(body),
  });
}

export function assistantTool<Name extends AgentTool>(name:Name,signal:AbortSignal,input:typeof AgentToolSchemas[Name]['_input']) {
  return assistantRequest<AgentToolResults[Name]>(name,signal,input);
}

/** The caller invalidates immediately on edits. Identity also protects against a late response after abort. */
export function useAssistantRequest(timeoutMs=45000) {
  const active=useRef<AbortController|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const cancel=useCallback(()=>{
    active.current?.abort();
    active.current=null;
    setBusy(false);
    setError('');
  },[]);
  useEffect(()=>()=>{active.current?.abort();active.current=null},[]);
  const run=useCallback(async <T,>(load:(signal:AbortSignal)=>Promise<T>,apply:(value:T)=>void)=>{
    if(active.current)return;
    const request=new AbortController();
    active.current=request;
    setBusy(true);
    setError('');
    const timeout=window.setTimeout(()=>{
      if(active.current!==request)return;
      request.abort();
      active.current=null;
      setError('请求超时，结果尚未核实。');
      setBusy(false);
    },timeoutMs);
    try {
      const value=await load(request.signal);
      if(active.current===request)apply(value);
    } catch(e) {
      if(active.current===request)setError(e instanceof Error?e.message:String(e));
    } finally {
      window.clearTimeout(timeout);
      if(active.current===request){
        active.current=null;
        setBusy(false);
      }
    }
  },[timeoutMs]);
  return {busy,error,run,cancel};
}

export function dateRange(nextWeek:boolean,now=new Date()) {
  const today=beijingTime(now.toISOString()).slice(0,10);
  const date=new Date(today+'T00:00:00Z');
  if(nextWeek)date.setUTCDate(date.getUTCDate()+8-(date.getUTCDay()||7));
  const from=date.toISOString().slice(0,10);
  date.setUTCDate(date.getUTCDate()+6);
  return {from,through:date.toISOString().slice(0,10)};
}

export type SessionDraft={
  plan:AgentPlan; requestId:string; occurredAt?: string;
  agent?: {provider:AgentProvider; day:string; suggestion:FollowupInterpretation;
    pending:FollowupInterpretation['replies']; checkNext:boolean};
};
export type Conditions={from:string;through:string;address:string;exclude:boolean;action:AgentTask['action_type']|''};
export function dueFilters(c:Conditions) {
  return {from:c.from,through:c.through,address_query:c.address.trim()||undefined,
    exclude_paused:c.exclude,action_type:c.action||undefined};
}

export function dueConditions(row: Extract<AssistantRouteResult, {kind:'due'}>): Conditions {
  return {from:row.from,through:row.through,address:row.address_query??'',
    action:row.action_type??'',exclude:row.exclude_paused??false};
}

type Launch={mode:'brief'|'follow'|'due'|'search';customerId?:string;query?:string;conditions?:Conditions;
  suggestion?:FollowupInterpretation;provider?:AgentProvider};
export function useAssistantSession() {
  const sourceOwner=useRef<{customer:string;text:string}|null>(null);
  const [launch,setLaunch]=useState<Launch|null>(null);
  const [selected,select]=useState<AgentBrief|null>(null);
  const [drafts,setDrafts]=useState<Record<string,SessionDraft>>({});
  function keep(id:string,draft?:SessionDraft){
    setDrafts(rows=>{
      const next={...rows};
      if(draft)next[id]=draft;
      else delete next[id];
      return next;
    });
  }
  function start(options:Launch) {
    if(options.suggestion) sourceOwner.current=null;
    if(options.mode!=='due' && selected?.customer_id!==options.customerId)select(null);
    setLaunch(options);
  }
  return {selected,select,drafts,keep,start,launch,sourceOwner,close:()=>setLaunch(null)};
}
export type AssistantSession=ReturnType<typeof useAssistantSession>;
