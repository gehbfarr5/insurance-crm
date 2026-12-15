import {useEffect,useRef,useState} from 'react';
import type {AssistantRouteResult, TodayQueryResult} from '@insurance-crm/shared';
import type {IntakeStart} from '../components/IntakePanel.js';
import {useAgentProvider} from '../components/ProviderChoice.js';
import {dueConditions,type AssistantSession} from './assistant.js';
import {composeText,TEXT_LIMIT} from './intake-draft.js';
import type {TodayQuery} from './useTodayQuery.js';

type Props={
  query:TodayQuery;
  active:boolean;
  session?:AssistantSession;
  open?:(start:IntakeStart)=>void;
  afterHandoff?:()=>void;
  quick?:boolean;
};

// Only an explicit @ selection binds a person. A previous search or open customer never binds new text.
export function useAgentDraft({query,active,session,open,afterHandoff,quick=false}:Props) {
  const agent=useAgentProvider(active);
  const [fallback,setFallback]=useState<IntakeStart|null>(null);
  const cancel=useRef<(()=>void)|undefined>(undefined);
  useEffect(()=>()=>{cancel.current?.();},[active]);
  const {text,files,mentions,state,run,clearComposer}=query;
  const people=mentions.map(({id,name,phone})=>({id,name,phone}));
  const person=people.length===1?people[0]:undefined;
  const many=people.length>1?people:undefined;
  const payload=composeText(text,files,many?.map(p=>p.name)??[]);
  const hasText=!!text.trim() || files.some(f=>f.textExcerpt);
  const busy=state.status==='loading';
  const eligible=active && !busy && !(quick && files.length) && !files.some(f=>f.reading||f.error)
    && payload.length<=TEXT_LIMIT;
  const canSend=eligible && hasText && agent.ready;
  const canWrite=hasText?canSend:eligible && !files.length;

  function submit(mode:'route'|'preview'='route'){
    const {provider}=agent;
    if(!canSend || !provider)return;
    const handoff=(result:Exclude<AssistantRouteResult,TodayQueryResult>)=>{
      if(result.kind==='intake'){
        const {preview}=result;
        if(preview?.model_status!=='configured' || !preview.items?.length && !preview.question?.trim()){
          throw new Error('Agent 没有返回可核对的草稿。原文已保留，请稍后重试。');
        }
        (open??setFallback)({text:payload,provider,person,people:many,preview});
        (afterHandoff??clearComposer)();
        return;
      }
      if(!session)throw new Error('助手工作区暂不可用，原文已保留。');
      if(result.kind==='due'){
        session.start({mode:'due',conditions:dueConditions(result)});
      }else if(result.kind==='customer'){
        if(person && result.query && result.query!==person.name && result.query!==person.phone?.slice(-4))
          throw new Error('查找条件与已关联客户不一致，请核对姓名或移除关联后重试。');
        session.start(person ? {mode:'brief',customerId:person.id} : {mode:'search',query:result.query});
      }else if(result.kind==='follow'){
        if(many)throw new Error('跟进每次只能关联一位客户，请保留一位后重试。');
        if(person && result.query && result.query!==person.name && result.query!==person.phone?.slice(-4)){
          throw new Error('原话中的客户与已关联客户不一致，请核对姓名或移除关联后重试。');
        }
        session.start({mode:'follow',query:person?undefined:result.query,customerId:person?.id,
          suggestion:result.suggestion,provider});
      }else{
        throw new Error('未识别 Agent 返回的处理方式，原文已保留。');
      }
    };
    const stop=run({mode,provider,text:payload,customer_id:person?.id},handoff);
    if(stop)cancel.current=stop;
  }

  function write(){
    if(!canWrite)return;
    if(hasText){submit('preview');return;}
    (open??setFallback)({person,people:many});
    if(people.length)(afterHandoff??clearComposer)();
  }
  const canRetry=canSend && state.status!=='idle' && state.request.provider===agent.provider;
  function retry(){
    if(canRetry)submit(state.request.mode);
  }
  return {agent,payload,canSend,canWrite,busy,submit,write,canRetry,retry,fallback,close:()=>setFallback(null)};
}
