import { useEffect, useRef, useState } from 'react';
import { conflictsWithPreference, isWechatTask, phoneRestriction } from '@insurance-crm/shared';
import { identityHint } from '../lib/customer-identity.js';
import { taskTitleField, allowsWechat, channelChange, planLabel, preferredPlan, timedDraft } from '../lib/contact-plan.js';
import { useScheduleReview } from './ScheduleReview.js';
import type { Followup, Interaction, IntakeItemInput, UpsertFollowupInput } from '@insurance-crm/shared';
import { ListChecks, CalendarClock } from 'lucide-react';
import { api, ApiRequestError, req } from '../api.js';
import { todayCacheSession } from '../lib/today-cache.js';
import { btn, btnGhost, btnPrimary, inputCls } from '../lib/ui.js';
import { type FollowupDraft, actionLabels, activeTasks, beijingTime, dueAt, taskTemplates } from '../lib/campaign-workflow.js';
import { ExistingTask, TaskDateFields } from './TaskSchedule.js';
import { plannedTime, sameDeadline } from '../lib/task-workflow.js';
import { WorkflowPanel } from './WorkflowPanel.js';
import { CustomerPicker, type PersonRef } from './CustomerPicker.js';

export function TaskFields({draft, change, restriction}:{
  restriction?:string|null;
  draft:FollowupDraft; change:(data: Partial<FollowupDraft>)=>void;
}) {
  const title=taskTitleField(draft);
  return <>
    {restriction && <p className="workflow-warn" role="status">{restriction}，{conflictsWithPreference(draft,restriction)?'当前待办与联系偏好冲突，请修改行动类型或标题。':'请核对跟进方式。'}</p>}
    <label>{title.wechat?'微信跟进内容 · 可选':'待办标题'}
      <input className={inputCls} required={!title.wechat} maxLength={title.maxLength} placeholder="例如，确认下周见面时间"
        value={title.value} onChange={e=>change({title:title.write(e.target.value)})} />
    </label>
    <div className="workflow-templates" aria-label="常用服务">
      {allowsWechat(restriction) && <button type="button" className={btn} onClick={()=>change(channelChange('wechat',draft.title))}>微信跟进</button>}
      {taskTemplates.filter(([,action])=>!restriction || action!=='call').map(([text,action_type])=><button key={text} type="button" className={btn}
        onClick={()=>change({title:text,action_type})}>{text}</button>)}
    </div>
    <label>行动类型
      <select className={inputCls} value={isWechatTask(draft)?'wechat':draft.action_type} onChange={e=>change(channelChange(e.target.value,draft.title))}>
        {allowsWechat(restriction) && <option value="wechat">微信</option>}
        {Object.entries(actionLabels).map(([value,title])=><option disabled={!!restriction && value==='call'} value={value} key={value}>{title}</option>)}
      </select>
    </label>
    <TaskDateFields value={draft} change={change}/>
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
  onOpenTask?:(id:string)=>void;
  onChanged?:()=>void;
}
export function TaskPanel(props:TaskPanelProps){
  return <TaskEditor key={props.customer?.id??'work'} {...props}/>;
}
function TaskEditor({onClose,onSaved,customer,initialTitle='',onStandalone,onOpenTask,onChanged}:TaskPanelProps) {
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
  const [prior,setPrior]=useState<{id:string;restriction:string|null;tasks:Followup[];items:Interaction[]}>();
  const [loadError,setLoadError]=useState('');
  const [notice,setNotice]=useState('');
  const [taskSaved,setTaskSaved]=useState<Followup>();
  const [moving,setMoving]=useState(false);
  const [busy,setBusy]=useState(false);
  const [kept,setKept]=useState(true);
  const [review,setReview]=useState(false);
  const [editing,setEditing]=useState<string>();
  const existing=useRef<HTMLDetailsElement>(null);
  const [retry,setRetry]=useState(0);
  const lock=useRef(false);
  useEffect(()=>{if(review || notice) note.current?.scrollIntoView({block:'nearest'})},[review,notice]);
  const id=draft.person?.id;
  const uncertain=!!draft.pending;
  const ready=id && prior?.id===id;
  const missingLink=draft.interactionId && (!ready || !prior?.items.some(i=>i.id===draft.interactionId));
  const restriction=ready ? prior?.restriction : null;
  const reviewTime=useScheduleReview(review && !uncertain ? timedDraft(draft) : null,id);
  const canSubmit=!editing && !!ready && !!draft.title.trim() && !missingLink && !reviewTime.blocked &&
    !conflictsWithPreference(draft,restriction);

  useEffect(()=>{
    let current=true;
    setLoadError('');
    setPrior(undefined);
    if(id) void api.getCustomer360(id).then(({customer,followups,interactions})=>{
      if(!current) return;
      if(customer.id!==id || customer.status!=='active') throw new Error('客户资料已经变化，请重新核对。');
      const restriction=phoneRestriction(customer);
      if(restriction) setDraft(old=>old.pending || old.action_type!=='call' || old.title.trim()
        ? old : {...old,...preferredPlan(restriction)});
      setPrior({id,restriction,tasks:activeTasks(followups,id),items:interactions.filter(i=>i.customer_id===id)});
    }).catch(e=>{if(current) setLoadError(e instanceof Error?e.message:'读取客户资料失败')});
    return ()=>{current=false};
  },[id,retry]);

  function update(data:Partial<TaskDraft>) {
    if(lock.current || uncertain || moving) return;
    if ('person' in data)setEditing(undefined);
    setTaskSaved(undefined);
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
         !sameDeadline(record.due_at,pending.due_at)) throw new Error('待办与提交内容未核对一致。');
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
    const invalid=note.current?.closest('form')?.querySelector<HTMLInputElement>('input:invalid');
    if(invalid){invalid.reportValidity();return}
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
  return <WorkflowPanel title="新建待办" onClose={onClose} busy={busy || moving} onSubmit={()=>void submit()}
    actions={<>
      {!uncertain && <button type="button" className={btnGhost} disabled={busy || moving} onClick={()=>{storeDraft(key,null);onClose()}}>放弃草稿</button>}
      <button type="button" className={btn} disabled={busy || moving} onClick={onClose}>稍后处理</button>
      <button type="submit" className={btnPrimary} disabled={busy || (!uncertain && !canSubmit)}>
        {busy?(draft.receipt?'正在核对…':'正在提交…'):uncertain?draft.receipt?'按原件核对':'原编号重试':review?'确认创建':'预览待办'}
      </button>
    </>}>
    {uncertain && !busy && <p role="status" className="workflow-warn">原提交尚未核实 · {draft.pending?.request_id?.slice(-8)}</p>}
    {restored && !uncertain && <p className="workflow-sub">已恢复本机草稿，关闭面板可继续保留。</p>}
    {!kept && <p role="alert" className="crm-error">设备无法暂存，请保持面板打开。</p>}
    <fieldset className="workflow-fields" disabled={busy || moving || uncertain}>
      <div className="workflow-party"><span>关联客户</span>
        {customer ? <strong>{customer.name} · {identityHint(customer.id,customer.phone)}</strong> :
          <CustomerPicker person={draft.person} onChange={person=>update({person,interactionId:''})}/>}
      </div>
      {loadError?<p role="alert" className="crm-error">{loadError} <button type="button" className={btn} onClick={()=>setRetry(v=>v+1)}>重读</button></p>
        :id && !ready ? <p role="status" className="workflow-sub">正在核对已有待办…</p>:null}
      {ready && !!prior?.tasks.length && <details ref={existing} className="workflow-summary" onToggle={e=>{
        if(!e.currentTarget.open && editing)e.currentTarget.open=true;
      }}>
        <summary>已有 {prior.tasks.length} 项未完成 · 查看、沿用或改期</summary>
        {prior.tasks.map(t=><ExistingTask key={t.id} task={t} restriction={restriction} owner={draft.person!.name}
          disabled={busy || uncertain || (!!editing && editing!==t.id)} onSaving={setMoving} onEditing={active=>{
            setEditing(active?t.id:undefined);setReview(false);setNotice('');setTaskSaved(undefined);
          }}
          onUse={()=>{onSaved('已沿用 '+t.title+' · '+plannedTime(t.due_at)+'，未新建待办');onClose()}}
          onOriginal={onOpenTask && kept ? ()=>{onClose();onOpenTask(t.id)} : undefined}
          onSaved={saved=>{
            setPrior(old=>old && old.id===saved.customer_id?{...old,tasks:activeTasks(old.tasks.map(f=>f.id===saved.id?saved:f),old.id)}:old);
            onChanged?.();
            setTaskSaved(saved);
          }}/>)}
        {taskSaved && <p role="status" className="task-save-status">
          已更新原待办 · {taskSaved.title} · {plannedTime(taskSaved.due_at)}。未新增待办，可以关闭面板。
        </p>}
        <button type="button" className={btn} disabled={!!editing} onClick={()=>{
          if(existing.current){existing.current.open=false;existing.current.nextElementSibling?.querySelector('input')?.focus()}
        }}>另建待办</button>
      </details>}
      <TaskFields draft={draft} change={update} restriction={restriction}/>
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
      <strong>CRM · {draft.person?.name} · {identityHint(draft.person?.id,draft.person?.phone)} · {draft.title}</strong>
      <p>{planLabel(draft)} · {draft.day || '未定日期'} {draft.day && (draft.time?draft.time+' 北京时间':'· 未定时')}</p>
      <p>{draft.priority==='high'?'重点':draft.priority==='low'?'低优先级':'常规'} · {draft.interactionId?'关联原沟通或活动':'不关联沟通'}</p>
      {draft.notes && <p>{draft.notes}</p>}
      {reviewTime.panel}
    </div>}
    {notice && <p role="alert" className="crm-error">{notice}</p>}
    </div>
  </WorkflowPanel>;
}

