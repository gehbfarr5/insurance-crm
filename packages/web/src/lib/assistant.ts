import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentBrief, AgentPlan, AgentTask, AgentTool, AgentToolResults, AgentToolSchemas } from '@insurance-crm/shared';
import { req } from '../api.js';
import { beijingTime } from './campaign-workflow.js';
import { dayKey, dayOffset } from './today-date.js';
import { ADDRESS_PRESETS } from './desk-filters.js';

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

export type SessionDraft={plan:AgentPlan;requestId:string};
export type Conditions={from:string;through:string;address:string;exclude:boolean;action:AgentTask['action_type']|''};
const actions:Record<string,Conditions['action']>={
  '联系':'','跟进':'','回电':'call','回访':'call','电话':'call','邀约':'invite','活动邀约':'invite','拜访':'visit',
  '保单检视':'policy_review','生日':'birthday','生日服务':'birthday','其他服务':'other',
};
export function refineConditions(current:Conditions,raw:string,now=new Date()):Conditions|null {
  const input=raw.trim().replace(/[。？?]$/,'').replace(/^(?:再)?只看/,'');
  if(!input)return null;
  if(/^(?:再)?排除暂停(?:电话|联系|拨打)(?:的|的客户)?$/.test(input))return {...current,exclude:true};
  const explicit=input.match(/^(?:住在|地址含|地址是|住宅地址含)(.{1,40})$/);
  if(explicit)return {...current,address:explicit[1]};
  const [,date,action]=input.match(/^(今天|明天|下周)?(?:的|要)?(回电|回访|电话|邀约|活动邀约|拜访|保单检视|生日|生日服务|其他服务|联系|跟进)?(?:的客户|的|客户|名单)?$/)??[];
  if(date||action) {
    const next={...current};
    if(date==='下周')Object.assign(next,dateRange(true,now));
    else if(date)next.from=next.through=dayOffset(dayKey(now),date==='今天'?0:1);
    if(action)next.action=actions[action];
    return next;
  }
  if(ADDRESS_PRESETS.some(region=>region===input)||/^城[南北东西]$/.test(input)||/^[\p{Script=Han}]{1,12}(?:区|市|路|街|县|乡|镇|小区)$/u.test(input)){
    return {...current,address:input};
  }
  return null;
}

type Launch={mode:'brief'|'follow'|'due'|'search';customerId?:string;query?:string;conditions?:Conditions};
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
    if(options.mode!=='due' && selected?.customer_id!==options.customerId)select(null);
    setLaunch(options);
  }
  return {selected,select,drafts,keep,start,launch,sourceOwner,close:()=>setLaunch(null)};
}
export type AssistantSession=ReturnType<typeof useAssistantSession>;

/** These shortcuts only open local tools. A draft still requires customer selection and a human preview. */
export function assistantIntent(text:string,selectedId?:string):Launch|null {
  const phrase=text.trim().replace(/[。？?]$/,'');
  const taskQuery=phrase.match(/^(今天|明天|下周)(?:要|需|需要|有|答应给谁)?(联系|回电|跟进|回访|邀约|拜访|保单检视|生日服务)(?:的)?(?:哪些人|哪些客户|谁|客户|名单)?$/);
  if(taskQuery){
    const conditions=refineConditions({...dateRange(false),address:'',exclude:false,action:''},taskQuery[1]+taskQuery[2]);
    if(conditions)return {mode:'due',conditions};
  }
  if(/^(后来打过吗|最近联系过吗|答应哪场|答应了哪场|还有什么承诺|还有哪些待办|上次聊到哪|上次说了什么|还有什么没办)$/.test(phrase)) {
    return {mode:'brief',customerId:selectedId};
  }
  if(/^(?:整理跟进|整理本次通话)/.test(phrase)||/(?:周|星期)[一二三四五六日天].*(?:待定|答应|明确说来|没定|不来)/.test(phrase)
    && /(?:接通|回电|回访|通话|邀约)/.test(phrase))return {mode:'follow',customerId:selectedId};
  const match=phrase.match(/^(?:查客户尾号|查客户|找客户|查一下客户|查尾号)\s*([\p{Script=Han}·]{2,8}|\d{4})$/u)
    ??phrase.match(/^([\p{Script=Han}·]{2,8})(?:上次说了什么|上次聊到哪|后来打过吗)(?:[？?，, ]+还有什么没办)?$/u);
  if(match)return {mode:'search',query:match[1]};
  return null;
}
