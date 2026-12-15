import { useEffect, useRef, useState } from 'react';
import type { Followup, Interaction, IntakeItemInput, UpsertFollowupInput } from '@insurance-crm/shared';
import { ListChecks, CalendarClock } from 'lucide-react';
import { api, ApiRequestError, req } from '../api.js';
import { todayCacheSession } from '../lib/today-cache.js';
import { btn, btnGhost, btnPrimary, inputCls } from '../lib/ui.js';
import { type FollowupDraft, actionLabels, activeTasks, beijingTime, dueAt, taskTemplates } from '../lib/campaign-workflow.js';
import { WorkflowPanel } from './WorkflowPanel.js';
import { CustomerPicker, type PersonRef } from './CustomerPicker.js';

export function TaskFields({draft, change}:{
  draft:FollowupDraft; change:(data: Partial<FollowupDraft>)=>void;
}) {
  return <>
    <label>待办标题
      <input className={inputCls} required maxLength={500} placeholder="例如，确认下周见面时间"
        value={draft.title} onChange={e=>change({title:e.target.value})} />
    </label>
    <div className="workflow-templates" aria-label="常用服务">
      {taskTemplates.map(([text,action_type])=><button key={text} type="button" className={btn}
        onClick={()=>change({title:text,action_type})}>{text}</button>)}
    </div>
    <label>行动类型
      <select className={inputCls} value={draft.action_type} onChange={e=>change({action_type:e.target.value as Followup['action_type']})}>
        {Object.entries(actionLabels).map(([value,title])=><option value={value} key={value}>{title}</option>)}
      </select>
    </label>
    <div className="workflow-date">
      <label>日期
        <input className={inputCls} type="date" value={draft.day}
          onChange={e=>change({day:e.target.value,...(!e.target.value?{time:''}:{})})}/>
      </label>
      <label>时间 · 北京
        <input className={inputCls} type="time" disabled={!draft.day} value={draft.time} onChange={e=>change({time:e.target.value})}/>
      </label>
    </div>
    <p className="workflow-sub">{draft.day ? draft.time?'按北京时间保存。':'只记录日期，不补时刻。':'未定日期，稍后可再安排。'}</p>
  </>;
}

const storage='crm.v2.task-drafts';
type TaskDraft = FollowupDraft & {
  person:PersonRef | null;
  notes:string;
  interactionId:string;
  priority:Followup['priority'];
  pending?: UpsertFollowupInput;
  receipt?:string;
};
function loadDrafts():Record<string,TaskDraft> {
  try {
    const stored=JSON.parse(sessionStorage.getItem(storage) || 'null');
    return stored?.items && stored.session===todayCacheSession() ? stored.items : {};
  } catch {return {}}
}
function storeDraft(key:string, value:TaskDraft|null) {
  try {
    const items=loadDrafts();
    if(value) items[key]=value;
    else delete items[key];
    if(Object.keys(items).length) sessionStorage.setItem(storage, JSON.stringify({session:todayCacheSession(),items}));
    else sessionStorage.removeItem(storage);
    return true;
  } catch {return false}
}
interface TaskPanelProps {
  onClose:()=>void;
  onSaved:(message:string)=>void;
  customer?:PersonRef;
  initialTitle?:string;
  onStandalone?:(text:string,item:IntakeItemInput)=>void;
}
export function TaskPanel(props:TaskPanelProps){
  return <TaskEditor key={props.customer?.id??'work'} {...props}/>;
}
function TaskEditor({onClose,onSaved,customer,initialTitle='',onStandalone}:TaskPanelProps) {
  const key=customer?.id ?? 'work';
  const [restored]=useState(()=>{
    const saved=loadDrafts()[key];
    if (!saved || (customer && saved.person?.id!==customer.id) ||
        (saved.pending && (saved.pending.customer_id!==saved.person?.id || !saved.pending.request_id || saved.pending.crm_only!==true))) return;
    return saved;
  });
  const mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false}},[]);
  const note=useRef<HTMLDivElement>(null);
  const [draft,setDraft]=useState<TaskDraft>(()=>restored?? {
    title:initialTitle,action_type:taskTemplates.find(([title])=>initialTitle.includes(title))?.[1]??'call',priority:'medium',day:'',time:'',notes:'',interactionId:'',person:customer??null,
  });
  const [prior,setPrior]=useState<{id:string;tasks:Followup[];items:Interaction[]}>();
  const [loadError,setLoadError]=useState('');
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  const [kept,setKept]=useState(true);
  const [review,setReview]=useState(false);
  const [retry,setRetry]=useState(0);
  const lock=useRef(false);
  useEffect(()=>{if(review || notice) note.current?.scrollIntoView({block:'nearest'})},[review,notice]);
  const id=draft.person?.id;
  const uncertain=!!draft.pending;
  const ready=id && prior?.id===id;
  const missingLink=draft.interactionId && (!ready || !prior?.items.some(i=>i.id===draft.interactionId));
  const canSubmit=!!ready && !!draft.title.trim() && !missingLink;

  useEffect(()=>{
    let current=true;
    setLoadError('');
    setPrior(undefined);
    if(id) void api.getCustomer360(id).then(({customer,followups,interactions})=>{
      if(!current) return;
      if(customer.id!==id || customer.status!=='active') throw new Error('客户资料已经变化，请重新核对。');
      setPrior({id,tasks:activeTasks(followups,id),items:interactions.filter(i=>i.customer_id===id)});
    }).catch(e=>{if(current) setLoadError(e instanceof Error?e.message:'读取客户资料失败')});
    return ()=>{current=false};
  },[id,retry]);

  function update(data:Partial<TaskDraft>) {
    if(lock.current || uncertain) return;
    setReview(false);
    setNotice('');
    const changing=Object.hasOwn(data,'person') && draft.person && draft.person.id!==data.person?.id;
    const next={...draft,...(changing?{title:'',notes:'',time:'',day:'',priority:'medium' as const,action_type:'call' as const}:{}),...data};
    setDraft(next);
    setKept(storeDraft(key,next));
  }
  async function submit(){
    if(lock.current || !id || (!canSubmit && !uncertain)) return;
    if(!review && !uncertain) {setReview(true);return}
    lock.current=true;
    setBusy(true);
    setNotice('');
    let pending=draft.pending;
    let receipt=draft.receipt;
    try {
      if(!pending) {
        pending={
          request_id:crypto.randomUUID(),customer_id:id,title:draft.title.trim(),due_at:dueAt(draft.day,draft.time),
          action_type:draft.action_type,priority:draft.priority,notes:draft.notes.trim() || null,crm_only:true,
          ...(draft.interactionId?{interaction_id:draft.interactionId}:{}),
        };
        const next={...draft,pending};
        setDraft(next);setKept(storeDraft(key,next));
      }
      if(!receipt){
        const saved=await req<Followup>('api/v1/followups',{method:'POST',body:JSON.stringify(pending)});
        if (!mounted.current)return;
        receipt=saved.id;
        const next={...draft,pending,receipt};
        setDraft(next);setKept(storeDraft(key,next));
      }
      const record=(await api.getCustomer360(id)).followups.find(t=>t.id===receipt && t.customer_id===id);
      if(!mounted.current)return;
      if(!record || record.external_sync_allowed!==false || record.title!==pending.title || record.priority!==pending.priority ||
        record.action_type!==pending.action_type || record.notes!==(pending.notes??null) || (record.interaction_id??null)!==(pending.interaction_id??null) ||
         beijingTime(record.due_at)!==beijingTime(pending.due_at)) throw new Error('待办与提交内容未核对一致。');
      storeDraft(key,null);
      onSaved('已核实 CRM 待办 · '+record.title);
      onClose();
    } catch(e) {
      if(!mounted.current)return;
      const known=!receipt && e instanceof ApiRequestError && e.status<500 && e.status!==408;
      if(known){
        const next={...draft,pending:undefined,receipt:undefined};
        setDraft(next);setKept(storeDraft(key,next));setReview(false);
      }
      setNotice((e instanceof Error?e.message:'保存中断')+(known?'':' 请按原编号核对，勿新建相同待办。'));
    } finally {setBusy(false);lock.current=false}
  }
  function standalone() {
    if(!onStandalone || busy || uncertain) return;
    try {
      if(draft.notes.length>16000) throw new Error('工作提醒备注不能超过 16000 字。');
      const text=['仅创建 iCloud 工作提醒',draft.title,draft.day,draft.time?draft.time+' 北京时间':''].filter(Boolean).join(' ');
      const item:IntakeItemInput={
        destination:'icloud_reminder',operation:'create',title:draft.title.trim(),body:draft.notes,
        due_at:dueAt(draft.day,draft.time),status:'open',
      };
      storeDraft(key,null);
      onClose();
      onStandalone(text,item);
    } catch(e){setNotice(e instanceof Error?e.message:'请核对时间，再转到提醒预览。')}
  }
  return <WorkflowPanel title="新建待办" onClose={onClose} busy={busy} onSubmit={()=>void submit()}
    actions={<>
      {!uncertain && <button type="button" className={btnGhost} disabled={busy} onClick={()=>{storeDraft(key,null);onClose()}}>放弃草稿</button>}
      <button type="button" className={btn} disabled={busy} onClick={onClose}>稍后处理</button>
      <button type="submit" className={btnPrimary} disabled={busy || (!uncertain && !canSubmit)}>
        {busy?(draft.receipt?'正在核对…':'正在提交…'):uncertain?draft.receipt?'按原件核对':'原编号重试':review?'确认创建':'预览待办'}
      </button>
    </>}>
    {uncertain && !busy && <p role="status" className="workflow-warn">原提交尚未核实 · {draft.pending?.request_id?.slice(-8)}</p>}
    {restored && !uncertain && <p className="workflow-sub">已恢复本机草稿，关闭面板可继续保留。</p>}
    {!kept && <p role="alert" className="crm-error">设备无法暂存，请保持面板打开。</p>}
    <fieldset className="workflow-fields" disabled={busy || uncertain}>
      <div className="workflow-party"><span>关联客户</span>
        {customer ? <strong>{customer.name}</strong> :
          <CustomerPicker person={draft.person} onChange={person=>update({person,interactionId:''})}/>}
      </div>
      {loadError?<p role="alert" className="crm-error">{loadError} <button type="button" className={btn} onClick={()=>setRetry(v=>v+1)}>重读</button></p>
        :id && !ready ? <p role="status" className="workflow-sub">正在核对已有待办…</p>:null}
      {ready && !!prior?.tasks.length && <details className="workflow-summary">
        <summary>已有 {prior.tasks.length} 项未完成 · 请核对是否重复</summary>
        {prior.tasks.map(t=><p key={t.id}>{t.title} · {beijingTime(t.due_at)||'未定日期'}</p>)}
      </details>}
      <TaskFields draft={draft} change={update}/>
      <label>优先级
        <select className={inputCls} value={draft.priority} onChange={e=>update({priority:e.target.value as Followup['priority']})}>
          <option value="high">重点</option><option value="medium">常规</option><option value="low">低</option>
        </select>
      </label>
      {ready && (!!prior?.items.length || draft.interactionId) && <label>关联原沟通或活动
        <select className={inputCls} value={draft.interactionId} onChange={e=>update({interactionId:e.target.value})}>
          <option value="">不关联</option>
          {prior?.items.map(i=><option key={i.id} value={i.id}>{beijingTime(i.occurred_at)} · {i.campaign_id?'活动 · ':''}{i.summary.slice(0,60)}</option>)}
        </select>
      </label>}
      {ready && missingLink && <p role="alert" className="crm-error">原沟通已变化，请重新选择。</p>}
      <label>备注<textarea className={inputCls} placeholder="客户的承诺或需要准备的材料" rows={3} value={draft.notes}
        maxLength={20000} onChange={e=>update({notes:e.target.value})}/></label>
      <p className="workflow-sub"><ListChecks size={14} aria-hidden /> 仅保存到 CRM，不向其他应用推送。</p>
      {!id && onStandalone && <button className={btn} type="button" disabled={!draft.title.trim()} onClick={standalone}>
        <CalendarClock size={14} aria-hidden/>无需关联客户，转到 iCloud 提醒预览
      </button>}
    </fieldset>
    <div ref={note}>
    {(review || uncertain) && <div role="status" className="workflow-summary">
      <strong>CRM · {draft.person?.name} · {draft.title}</strong>
      <p>{actionLabels[draft.action_type]} · {draft.day || '未定日期'} {draft.time && draft.time+' 北京时间'}</p>
      <p>{draft.priority==='high'?'重点':draft.priority==='low'?'低优先级':'常规'} · {draft.interactionId?'关联原沟通或活动':'不关联沟通'}</p>
      {draft.notes && <p>{draft.notes}</p>}
    </div>}
    {notice && <p role="alert" className="crm-error">{notice}</p>}
    </div>
  </WorkflowPanel>;
}

