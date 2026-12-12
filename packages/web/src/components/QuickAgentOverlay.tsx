import {useEffect, useRef, useState} from 'react';
import {Asterisk, CalendarDays, Maximize2, NotebookPen, Phone, UsersRound, X} from 'lucide-react';
import type {CalendarEntry, TodayScreeningFilters} from '@insurance-crm/shared';
import {useDialogControl} from '../lib/dialog.js';
import {composeText, looksLikeWriteIntent, TEXT_LIMIT} from '../lib/intake-draft.js';
import {useAgentDraft} from '../lib/useAgentDraft.js';
import type {TodayQuery} from '../lib/useTodayQuery.js';
import {AgentSendButton} from './AgentSendButton.js';
import {IntakePanel, type IntakeStart} from './IntakePanel.js';
import {chosenProvider, providerKey, useProviderAvailability, type Provider} from './ProviderChoice.js';
import {QueryContent} from './TodayAgent.js';
import {assistantIntent, type AssistantSession} from '../lib/assistant.js';
import {AssistantActions} from './AssistantActions.js';

interface Props {
  open: boolean;
  query: TodayQuery;
  session?:AssistantSession;
  currentId?:string;
  disabled: boolean;
  onClose: () => void;
  onEvent: (event: CalendarEntry) => void;
  onCustomer: (id: string) => void;
  onScreening: (filters: TodayScreeningFilters, selectionKey?: string) => void;
  onCalendar: (date?: string) => void;
  onNavigate: (target: 'today' | 'desk' | 'calendar' | 'tasks' | 'sync') => void;
  onQuickCall: () => void;
  onOpenIntake: (initialText?: string) => void;
  onStartIntake?: (start:IntakeStart) => void;
  onExpand?: () => void;
  onSaved: () => void;
}

export function QuickAgentOverlay({
  open,query,disabled,onClose,onEvent,onCustomer,onScreening,onCalendar,onNavigate,
  onQuickCall,onOpenIntake,onStartIntake,onExpand,onSaved,session,currentId,
}:Props) {
  const {ref,close}=useDialogControl(open,onClose);
  const field=useRef<HTMLTextAreaElement>(null);
  const [provider,setProvider]=useState<Provider>(chosenProvider);
  const {text,setText,state,run,dismiss,mentions,setMentions,files,clearComposer}=query;
  const people=mentions.map(({id,name,phone})=>({id,name,phone}));
  const payload=composeText(text,[],people.map(m=>m.name));
  const occupied=!!text || !!people.length || !!files.length;
  const editor=useAgentDraft(JSON.stringify([text,provider,people.map(m=>m.id),open,disabled,files.length]),onStartIntake ?
    (start)=>{onClose();onStartIntake(start);} : undefined);
  const availability=useProviderAvailability(open && !disabled);
  const unavailable=availability(provider).unavailable;
  const canSend=!unavailable && !disabled && !files.length && !!text.trim() && !editor.busy && state.status!=='loading';
  useEffect(()=>{
    if(!open) return;
    setProvider(chosenProvider());
    const tick=requestAnimationFrame(()=>field.current?.focus({preventScroll:true}));
    return ()=>cancelAnimationFrame(tick);
  },[open]);
  useEffect(()=>{
    const el=field.current;
    if(!open || !el)return;
    el.style.height='auto';
    el.style.height=el.scrollHeight+'px';
  },[text,open]);

  function write(manual=false){
    if(disabled || files.length || editor.busy || (unavailable && !manual && !!text.trim()))return;
    dismiss();
    const method=manual?'manual':provider;
    if(!text.trim() && people.length && onStartIntake){
      onClose();
      onStartIntake({person:people.length===1?people[0]:undefined,people:people.length>1?people:undefined});
      clearComposer();
      return;
    }
    if(!text.trim() || (!onStartIntake && method==='manual' && !people.length)){
      onClose();onOpenIntake(text.trim() || undefined);
      if(text.trim())clearComposer();
      return;
    }
    void editor.begin(payload,method,people,clearComposer);
  }
  const queryLimit=!looksLikeWriteIntent(text) && payload.length>600;
  function submit(){
    if(!canSend || queryLimit)return;
    const intent=assistantIntent(text,mentions.length>1?undefined:mentions[0]?.id??currentId??session?.selected?.customer_id);
    if(intent&&session){dismiss();session.start(intent);return;}
    if(looksLikeWriteIntent(text)) write();
    else void run({text:payload,provider});
  }
  function fill(v:string){setText(v);field.current?.focus();}
  return (
    <dialog aria-label="快捷聊天" className="agent-chat" ref={ref}>
      <div className="agent-chat-frame">
        <header>
          <strong><Asterisk size={19} strokeWidth={2.25}/>快捷聊天</strong>
          {onExpand && <button aria-label="在助手中继续" title="在助手中继续" className="today-tool-btn today-tool-btn--icon" onClick={()=>{onClose();onExpand();}}><Maximize2 size={15}/></button>}
          <button className="today-tool-btn today-tool-btn--icon" onClick={close} aria-label="关闭快捷聊天"><X size={17}/></button>
        </header>
        <div className="agent-thread" aria-live="polite">
          {state.status==='idle' && !editor.busy && !editor.error && <div className="agent-thread-empty">
            <Asterisk size={30} strokeWidth={2.5} aria-hidden="true"/>
            <h2>需要帮忙处理什么？</h2>
            <p>可以查日程、筛选名单，或先整理一段记录。</p>
            <div className="today-quick-pills">
              <button disabled={disabled || !!files.length} className="today-quick-pill" onClick={()=>write()}><NotebookPen size={14}/>记一笔</button>
              <button disabled={disabled} className="today-quick-pill" onClick={()=>{onClose();onQuickCall();}}><Phone size={14}/>补录通话</button>
              <button disabled={disabled || occupied} className="today-quick-pill" onClick={()=>fill('查一下未来两周有哪些日程')}><CalendarDays size={14}/>查日程</button>
              <button disabled={disabled || occupied} className="today-quick-pill" onClick={()=>fill('筛选近七天没有外呼的客户')}><UsersRound size={14}/>筛客户</button>
            </div>
            <AssistantActions query={query} session={session} currentId={currentId} disabled={disabled}/>
          </div>}
          {state.status!=='idle' && <p className="agent-message">{state.request.text}</p>}
          {editor.busy && <p>正在整理，稍后请核对原文…</p>}
          {editor.error && <div role="alert"><p>{editor.error}</p><button className="crm-link" onClick={()=>write(true)}>手动整理</button></div>}
          {state.status==='loading' && <p>正在查询…</p>}
          {state.status==='error' && <div role="alert"><p>{state.message}</p><button disabled={disabled} className="crm-link" onClick={()=>void run({...state.request,provider})}>重试</button></div>}
          {state.status==='success' && <QueryContent result={state.result}
            onRetry={()=>void run({...state.request,provider})} onSwitchToWrite={()=>write()}
            onEvent={event=>{onClose();onEvent(event);}} onCustomer={id=>{onClose();onCustomer(id);}}
            onCalendar={day=>{onClose();onCalendar(day);}} onScreening={(f,key)=>{onClose();onScreening(f,key);}} disabled={disabled}/>}
          {state.status!=='idle' && <button className="crm-link" onClick={()=>{dismiss();if(!files.length)clearComposer();field.current?.focus();}}>新对话</button>}
        </div>
        {unavailable && <p className="crm-error" role="alert">{availability(provider).message}，请切换整理方式。</p>}
        {queryLimit && <p className="crm-error">查询请缩短至 600 字以内。</p>}
        <form className="agent-quick-composer" onSubmit={e=>{e.preventDefault();submit();}}>
          {!!files.length && <p className="today-meta" role="status">草稿有附件，请在助手中继续整理。</p>}
          {!!mentions.length && <div className="today-chips-bar">
            {mentions.map(m=><span key={m.id} className="today-ctx-chip">
              <span className="today-ctx-chip-name">@{m.name}</span>
              <span className="today-ctx-chip-sub">{m.meta}</span>
              <button type="button" className="today-ctx-chip-rm" aria-label={'移除 '+m.name}
                onClick={()=>setMentions(prev=>prev.filter(x=>x.id!==m.id))}><X size={12}/></button>
            </span>)}
          </div>}
          <textarea aria-label="聊天内容" ref={field} rows={1} maxLength={TEXT_LIMIT} placeholder={disabled?'联网后可用':'输入指令，Shift + Enter 换行'}
            disabled={disabled} value={text} onChange={e=>setText(e.target.value)}
            onKeyDown={e=>{if(e.key==='Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode!==229){e.preventDefault();submit();}}}/>
          <div>
            <select aria-label="整理方式" disabled={disabled} value={provider} onChange={e=>{
              const p=e.target.value as Provider;setProvider(p);
              localStorage.setItem(providerKey,p);window.dispatchEvent(new Event('crm:provider-changed'));
            }}>
              {(['manual','deepseek','antigravity','custom'] as const).map((id,i)=>{
                const {unavailable,message}=availability(id);
                return <option key={id} disabled={unavailable} value={id}>
                  {['手动整理','DeepSeek','Antigravity CLI','自定义 API'][i]}{message && ' · '+message}
                </option>;
              })}
            </select>
            <button type="button" className="crm-link" onClick={()=>{onClose();onNavigate('sync');}}>设置</button>
            <AgentSendButton variant="docked" ready={canSend&&!queryLimit} busy={editor.busy || state.status==='loading'} disabled={!canSend||queryLimit}/>
          </div>
        </form>
      </div>
      {editor.fallback && <IntakePanel start={editor.fallback} source={null} onSaved={onSaved} onClose={editor.close}
        onCustomer={id=>{editor.close();onClose();onCustomer(id);}}/>}
    </dialog>
  );
}
