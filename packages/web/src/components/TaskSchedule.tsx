import { useLayoutEffect, useRef, useState } from 'react';
import { allowsWechat } from '../lib/contact-plan.js';
import { conflictsWithPreference, wechatTitle } from '@insurance-crm/shared';
import { useScheduleReview } from './ScheduleReview.js';
import { LockKeyhole } from 'lucide-react';
import type { Followup, Interaction } from '@insurance-crm/shared';
import { api, type Customer360Response } from '../api.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { changeCrmTask } from '../lib/task-actions.js';
import { changedDeadline, plannedTime, sameDeadline, taskPriorities, timeFields } from '../lib/task-workflow.js';
import { btn, btnGhost, btnPrimary, inputCls } from '../lib/ui.js';
import { DatePickerPopover } from './DatePicker.js';
import './task-schedule.css';

type Fields={day:string;time:string};

export function TaskDateFields({value,change,popover=false,disabled=false,prefix=''}:{
  value:Fields; change:(fields:Fields)=>void; popover?:boolean; disabled?:boolean; prefix?:string;
}) {
  const updateDay=(day:string)=>change({day,time:day?value.time:''});
  return <div className="task-time-fields">
    {popover ? <div>日期<DatePickerPopover revealOnOpen value={value.day} ariaLabel="新到期日期" onChange={updateDay} disabled={disabled}/></div> :
      <label>{prefix}日期
        <input className={inputCls} type="date" disabled={disabled} value={value.day} onChange={e=>updateDay(e.target.value)}/>
      </label>}
    <label>{prefix}时间 · 北京
      <input className={inputCls} type="time" disabled={disabled || !value.day} value={value.time}
        onChange={e=>change({...value,time:e.target.value})}/>
    </label>
    {value.time && <button className="crm-link" disabled={disabled} type="button" onClick={()=>change({...value,time:''})}>只留日期</button>}
  </div>;
}

export function TaskSchedule({due,busy,onSave,onCancel,popover=false,native=false,task}:{
  task?: Followup;
  due:string|null; busy:boolean; onSave:(due:string|null)=>void; onCancel?:()=>void;
  popover?:boolean; native?:boolean;
}) {
  const [value,setValue]=useState(()=>timeFields(due));
  const editor=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    const region=editor.current;
    if(!onCancel || !region) return;
    // Avoid opening the phone's native date picker for a time-only edit.
    const first=window.matchMedia('(pointer:coarse)').matches ? region : region.querySelector<HTMLInputElement>('input[type=date]');
    first?.focus({preventScroll:true});
    const bounds=region.getBoundingClientRect();
    if(bounds.top<60 || bounds.bottom>window.innerHeight-24) region.scrollIntoView({block:'center'});
  },[]);
  let next:string|null=null, error='';
  try { next=changedDeadline(due,value.day,value.time) }
  catch(e) { error=e instanceof Error?e.message:'请核对日期和时间'; }
  const changed=!sameDeadline(due,next);
  const schedule=useScheduleReview(changed ? next : null,task?.customer_id,task?.id);
  return <section ref={editor} tabIndex={onCancel?-1:undefined} className="task-schedule" aria-label="待办改期" onKeyDown={e=>{
    if(e.key==='Enter' && e.target instanceof HTMLInputElement)e.preventDefault();
  }}>
    <TaskDateFields value={value} change={setValue} popover={popover} disabled={busy} prefix="新"/>
    {error?<p role="alert" className="crm-error">{error}</p>:
      <p className="workflow-sub" aria-live="polite">
        {changed ? '原计划 '+plannedTime(due)+' → '+plannedTime(next) : '可只改时刻，日期保持不变。'}
      </p>}
    {schedule.panel}
    <div className="crm-actions">
      {popover && value.day && <button type="button" className={btnGhost} disabled={busy} onClick={()=>setValue({day:'',time:''})}>改为未定日期</button>}
      {(onCancel || changed) && <button type="button" className={btn} disabled={busy}
        onClick={()=>onCancel?onCancel():setValue(timeFields(due))}>取消改期</button>}
      <button type="button" className={btnPrimary} disabled={busy || !!error || !changed || schedule.blocked}
        onClick={e=>{
          const invalid=e.currentTarget.closest('.task-schedule')?.querySelector<HTMLInputElement>('input:invalid');
          if(invalid){invalid.reportValidity();return}
          onSave(next);
        }}>{native?'预览原提醒改期':'确认改期'}</button>
    </div>
  </section>;
}

export function ChannelConflict({task,restriction=task.phone_restriction,busy,onChange}:{
  task:Followup;restriction?:string|null;busy?:boolean;onChange?:()=>void;
}) {
  if(task.status!=='open' || !conflictsWithPreference(task,restriction))return null;
  return <div className="crm-phone-review">
    <strong>{task.action_type==='call'?'回电':'跟进方式'}与当前档案冲突 · {restriction}</strong>
    {task.icloud_reminder_id ? <span>已关联 iCloud，请核对原提醒，不会自动改写。</span>
      : onChange && allowsWechat(restriction) && <button type="button" className="crm-link" disabled={busy}
        onClick={()=>{
          if(window.confirm('将「'+task.title+'」改为「'+wechatTitle(task.title)+'」？保留原时间、备注和关联，仅在 CRM 中更新。'))onChange();
        }}>改为微信跟进，保留时间</button>}
  </div>;
}

export function TaskSource({task,disabled=false}:{task:Followup;disabled?:boolean}) {
  if(!task.interaction_id) return null;
  return <InteractionSource key={task.interaction_id} customerId={task.customer_id} interactionId={task.interaction_id} disabled={disabled}/>;
}

export function InteractionSource({customerId,interactionId,memberId,slot,disabled=false}:{
  customerId:string; interactionId:string; memberId?:string; slot?:string; disabled?:boolean;
}) {
  const [source,setSource]=useState<Interaction & {annotations:Customer360Response['interaction_annotations']}>();
  const [notice,setNotice]=useState('');
  const [loading,setLoading]=useState(false);
  const label=memberId?'答复通话':'原沟通';
  async function read() {
    if(source){setSource(undefined);return}
    setLoading(true);setNotice('');
    try {
      const detail=await api.getCustomer360(customerId,interactionId);
      const item=detail.interactions.find(i=>i.id===interactionId && i.customer_id===customerId);
      if(!item || detail.customer.id!==customerId || (memberId && (item.channel!=='phone' ||
        !detail.call_links?.some(l=>l.interaction_id===interactionId && l.member_id===memberId)))) {
        throw new Error('暂未读到关联原话，请刷新核对。');
      }
      setSource({...item,annotations:detail.interaction_annotations?.filter(a=>a.interaction_id===interactionId)});
    } catch(e) {setNotice(e instanceof Error?e.message:'请重新读取原沟通。')}
    finally {setLoading(false)}
  }
  return <div className="task-source">
    <button className="crm-link" type="button" aria-expanded={!!source} disabled={disabled || loading}
      onClick={()=>void read()}>{loading?'读取中…':(source?'收起':'查看')+label}{slot && ' · '+slot}</button>
    {source && <blockquote>{beijingTime(source.occurred_at)} · {source.summary}
      {source.annotations?.map(a=><p key={a.id}>补充 · {beijingTime(a.created_at)} · {a.text}</p>)}
    </blockquote>}
    {notice && <p className="crm-error" role="alert">{notice}</p>}
  </div>;
}

// Existing tasks can be inspected without changing the enclosing draft.
export function ExistingTask({task,owner,disabled,onSaved,onUse,onOriginal,onEditing,onSaving,restriction}:{
  restriction?:string|null;
  task:Followup;owner:string;disabled?:boolean;onSaved:(saved:Followup)=>void;
  onUse?:()=>void;onOriginal?:()=>void;onEditing?:(editing:boolean)=>void;onSaving?:(saving:boolean)=>void;
}) {
  const [editing,setEditing]=useState(false);
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const lock=useRef(false);
  const returnToRow=useRef(false);
  const row=useRef<HTMLParagraphElement>(null);
  useLayoutEffect(()=>{
    if(!editing && returnToRow.current) {
      returnToRow.current=false;
      row.current?.focus({preventScroll:true});
      row.current?.scrollIntoView({block:'nearest'});
    }
  },[editing]);
  const changeMode=(next:boolean)=>{
    returnToRow.current=!next;
    setError('');setEditing(next);onEditing?.(next);
  };
  const busy=disabled || saving;
  const conflict=conflictsWithPreference(task,restriction);
  async function save(change:{due_at:string|null}|{wechat:true}){
    if(lock.current || busy)return;
    lock.current=true;setSaving(true);onSaving?.(true);setError('');
    try {
      const saved=await changeCrmTask(task,owner,change,()=>{});
      changeMode(false);
      onSaved(saved);
    } catch(e) {setError(e instanceof Error?e.message:'改期结果待核对')}
    finally {lock.current=false;setSaving(false);onSaving?.(false)}
  }
  return <div className="task-existing">
    <p ref={row} tabIndex={-1}><strong>{task.title}</strong> · {taskPriorities[task.priority]} · {plannedTime(task.due_at)}</p>
    {task.notes && <p className="workflow-sub">{task.notes}</p>}
    <TaskSource task={task}/>
    {conflict && <ChannelConflict task={task} restriction={restriction} busy={busy} onChange={()=>void save({wechat:true})}/>}
    {editing && !conflict ? <>
      <small>只保存原待办的计划时间，不提交当前表单。</small>
      <TaskSchedule task={task} due={task.due_at} busy={!!busy} onSave={due=>void save({due_at:due})} onCancel={()=>changeMode(false)}/>
    </> : <div className="crm-actions">
      {onUse && !conflict && <button type="button" className={btn} disabled={busy} onClick={onUse}>沿用此项</button>}
      {task.icloud_reminder_id ? <>
        <span className="workflow-sub"><LockKeyhole size={13} aria-hidden/> 已关联 iCloud，需先核对原提醒</span>
        {onOriginal && <button type="button" className={btn} disabled={busy} onClick={onOriginal}>核对原提醒</button>}
      </> : !conflict && <button type="button" className={btn} disabled={busy} onClick={()=>changeMode(true)}>改期</button>}
    </div>}
    {error && <p role="alert" className="crm-error">{error}</p>}
  </div>;
}
