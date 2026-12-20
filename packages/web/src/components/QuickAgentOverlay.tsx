import {useEffect, useRef} from 'react';
import {Asterisk, CalendarDays, Maximize2, NotebookPen, Phone, UsersRound, X} from 'lucide-react';
import type {CalendarEntry, TodayScreeningFilters} from '@insurance-crm/shared';
import {useDialogControl} from '../lib/dialog.js';
import {TEXT_LIMIT} from '../lib/intake-draft.js';
import {useAgentDraft} from '../lib/useAgentDraft.js';
import type {TodayQuery} from '../lib/useTodayQuery.js';
import {AgentSendButton} from './AgentSendButton.js';
import {IntakePanel, type IntakeStart} from './IntakePanel.js';
import {AgentStatus,AgentNotice} from './ProviderChoice.js';
import {QueryContent} from './TodayAgent.js';
import type {AssistantSession} from '../lib/assistant.js';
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
  onStartIntake?: (start:IntakeStart) => void;
  onExpand?: () => void;
  onSaved: () => void;
}

export function QuickAgentOverlay({
  open,query,disabled,onClose,onEvent,onCustomer,onScreening,onCalendar,onNavigate,
  onQuickCall,onStartIntake,onExpand,onSaved,session,currentId,
}:Props) {
  const {ref,close}=useDialogControl(open,onClose);
  const field=useRef<HTMLTextAreaElement>(null);
  const {text,setText,state,dismiss,mentions,setMentions,files,clearComposer}=query;
  const occupied=!!text || !!mentions.length || !!files.length;
  const editor=useAgentDraft({query,session,quick:true,active:open && !disabled,
    open:onStartIntake ? start=>{onClose();onStartIntake(start);} : undefined});
  const {agent,canSend,submit,write}=editor;
  useEffect(()=>{
    if(!open) return;
    const tick=requestAnimationFrame(()=>field.current?.focus({preventScroll:true}));
    return ()=>cancelAnimationFrame(tick);
  },[open]);
  useEffect(()=>{
    const el=field.current;
    if(!open || !el)return;
    el.style.height='auto';
    el.style.height=el.scrollHeight+'px';
  },[text,open]);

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
          {state.status==='idle' && <div className="agent-thread-empty">
            <Asterisk size={30} strokeWidth={2.5} aria-hidden="true"/>
            <h2>需要帮忙处理什么？</h2>
            <p>可以查日程、筛选名单，或先整理一段记录。</p>
            <div className="today-quick-pills">
              <button disabled={!editor.canWrite} className="today-quick-pill" onClick={write}><NotebookPen size={14}/>记一笔</button>
              <button disabled={disabled} className="today-quick-pill" onClick={()=>{onClose();onQuickCall();}}><Phone size={14}/>补录通话</button>
              <button disabled={disabled || occupied} className="today-quick-pill" onClick={()=>fill('查一下未来两周有哪些日程')}><CalendarDays size={14}/>查日程</button>
              <button disabled={disabled || occupied} className="today-quick-pill" onClick={()=>fill('筛选近七天没有电话记录的客户')}><UsersRound size={14}/>筛客户</button>
            </div>
            <AssistantActions query={query} canSend={canSend} sendText={()=>submit()} session={session} currentId={currentId} disabled={disabled}/>
          </div>}
          {state.status!=='idle' && <p className="agent-message">{state.request.text}</p>}
          {editor.busy && <p>保顾 Agent 正在处理，写入前会请你确认。</p>}
          {state.status==='error' && <div role="alert"><p>{state.message}</p><button disabled={!editor.canRetry} className="crm-link" onClick={editor.retry}>重试</button></div>}
          {state.status==='success' && <QueryContent result={state.result}
            canRetry={editor.canRetry} canWrite={editor.canWrite} onRetry={editor.retry} onSwitchToWrite={write}
            onEvent={event=>{onClose();onEvent(event);}} onCustomer={id=>{onClose();onCustomer(id);}}
            onCalendar={day=>{onClose();onCalendar(day);}} onScreening={(f,key)=>{onClose();onScreening(f,key);}} disabled={disabled}/>}
          {state.status!=='idle' && <button className="crm-link" onClick={()=>{dismiss();if(!files.length)clearComposer();field.current?.focus();}}>新对话</button>}
        </div>
        {!disabled && <AgentNotice agent={agent} composing={!!text.trim() && !files.length && state.status==='idle'} multiple={mentions.length>1}/>}
        {editor.payload.length>TEXT_LIMIT && <p className="crm-error" role="alert">文字总数超过 16,000 字，请拆分后提交。</p>}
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
            <AgentStatus agent={agent} compact/>
            <button type="button" className="crm-link" onClick={()=>{onClose();onNavigate('sync');}}>设置</button>
            <AgentSendButton variant="docked" ready={canSend} busy={editor.busy} disabled={!canSend}/>
          </div>
        </form>
      </div>
      {editor.fallback && <IntakePanel start={editor.fallback} source={null} onSaved={onSaved} onClose={editor.close}
        onCustomer={id=>{editor.close();onClose();onCustomer(id);}}/>}
    </dialog>
  );
}
