import { useEffect, useRef, useState } from 'react';
import { preferredPlan, timedDraft } from '../lib/contact-plan.js';
import { useScheduleReview } from './ScheduleReview.js';
import { identityHint } from '../lib/customer-identity.js';
import { conflictsWithPreference, phoneRestriction, isNextCampaign, type CampaignListItem, type EventBinding, type Followup, type MemberReviewInput } from '@insurance-crm/shared';
import { api, ApiRequestError } from '../api.js';
import { activeTasks, beijingTime, nextTask, type FollowupDraft, type Member, type NextStep } from '../lib/campaign-workflow.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';
import { EventLookup } from './CampaignBinding.js';
import { ExistingTask } from './TaskSchedule.js';
import { plannedTime, sameDeadline } from '../lib/task-workflow.js';
import { TaskFields } from './TaskPanel.js';
import { WorkflowPanel } from './WorkflowPanel.js';

export function MemberReview({
  campaignId,member,campaigns,reload,close,frozen=false,
}:{
  campaignId:string;
  frozen?:boolean;
  member:Member;
  campaigns:CampaignListItem[];
  reload:()=>Promise<void>;
  close:()=>void;
}) {
  const [quote,setQuote]=useState('');
  const [judgment,setJudgment]=useState('');
  const [stage,setStage]=useState<NonNullable<MemberReviewInput['stage']>|''>('');
  const [choice,setChoice]=useState<NextStep['kind']|'none'>('none');
  const [followup,setFollowup]=useState('');
  const [editing,setEditing]=useState<string>();
  const [moving,setMoving]=useState(false);
  const [restriction,setRestriction]=useState<string|null>(null);
  const [tasks,setTasks]=useState<Followup[]>();
  const [draft,setDraft]=useState<FollowupDraft>({title:'',action_type:'call',day:'',time:''});
  const [nextCampaign,setNextCampaign]=useState('');
  const [event,setEvent]=useState<EventBinding|null>(null);
  const [loadError,setLoadError]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [reviewVersion,setVersion]=useState(member.updated_at);
  const [retry,setRetry]=useState(0);
  const [pending,setPending]=useState<Omit<MemberReviewInput,'followup_id'>>();
  const [receipt,setReceipt]=useState<{interaction_id:string;followup_id:string|null}>();
  const lock=useRef(false);
  const sourceCampaign=campaigns.find(c=>c.id===campaignId);
  const available=campaigns.filter(c=>sourceCampaign && isNextCampaign(sourceCampaign,c))
    .sort((a,b)=>Date.parse(a.event_date!)-Date.parse(b.event_date!));
  const selected=available.find(c=>c.id===nextCampaign);
  const currentTask=tasks?.find(t=>t.id===followup);
  const conflictingTask=currentTask && conflictsWithPreference(currentTask,restriction);
  const stale=reviewVersion!==member.updated_at;
  const incomplete=choice==='existing' ? !currentTask || conflictingTask : choice==='campaign' ? !selected :
    choice==='event' ? !event : choice==='new' ? !tasks || !draft.title.trim() :
    !quote.trim() && !judgment.trim() && !stage;
  const schedule=useScheduleReview(choice==='new' && !pending && !editing ? timedDraft(draft) : null,member.customer_id);
  const blocked=!pending && (frozen || stale || incomplete || !!editing || schedule.blocked ||
    (choice==='new' && conflictsWithPreference(draft,restriction)));
  const taskCard=(t:Followup,allowUse:boolean)=><ExistingTask key={t.id} task={t} restriction={restriction} owner={member.customer_name}
    disabled={busy || !!pending || (!!editing && editing!==t.id)}
    onEditing={active=>setEditing(active?t.id:undefined)} onSaving={setMoving}
    onUse={allowUse?()=>{setFollowup(t.id);setChoice('existing')}:undefined}
    onSaved={saved=>{
      setTasks(rows=>rows && activeTasks(rows.map(f=>f.id===saved.id?saved:f),member.customer_id));
      // Rescheduling does not select this task as the next step.
    }}/>;

  useEffect(()=>{
    let current=true;
    setTasks(undefined);
    setLoadError('');
    api.getCustomer360(member.customer_id).then(d=>{
      if(!current)return;
      const reason=phoneRestriction(d.customer);
      setRestriction(reason);
      if(reason)setDraft(old=>old.action_type==='call' && !old.title ? {...old,...preferredPlan(reason)} : old);
      setTasks(activeTasks(d.followups,member.customer_id));
    }).catch((e:Error)=>{if(current) setLoadError(e.message)});
    return ()=>{current=false};
  },[member.customer_id,retry]);

  function getNext():NextStep|undefined {
    if(choice==='existing'){
      if (!currentTask) throw new Error('请选择同一客户的未完成待办');
      return {kind:'existing',id:currentTask.id,expected_version:currentTask.version};
    }
    if(choice==='new') return nextTask(draft);
    if(choice==='campaign'){
      if (!selected) throw new Error('请核对可用的下一场活动');
      return {kind:'campaign',campaign_id:selected.id,expected_event_date:selected.event_date!};
    }
    if(choice==='event'){
      if (!event) throw new Error('请先选择已核实的原日程');
      return {kind:'event',event_binding:event};
    }
  }

  async function save(){
    if(lock.current || blocked) return;
    lock.current=true;setBusy(true);setError('');
    let saved=receipt;
    try {
      const body:Omit<MemberReviewInput,'followup_id'>=pending ?? {
        request_id:crypto.randomUUID(),expected_updated_at:reviewVersion,
        ...(stage?{stage}:{}),...(quote.trim()?{quote:quote.trim()}:{}),
        ...(judgment.trim()?{judgment:judgment.trim()}:{}),next:getNext(),
      };
      setPending(body);
      if(!saved){
        saved=await api.reviewMember(campaignId,member.customer_id,body);
        setReceipt(saved);
      }
      const [detail,list]=await Promise.all([api.getCustomer360(member.customer_id,saved.interaction_id),api.getCampaigns()]);
      const source=list.find(c=>c.id===campaignId)?.members.find(m=>m.id===member.id);
      const review=source?.reviews?.find(r=>r.interaction_id===saved?.interaction_id);
      if (!review || saved.interaction_id!==body.request_id ||
          review.quote!==(body.quote??null) || review.judgment!==(body.judgment??null) ||
          !detail.interactions.some(i=>i.id===saved?.interaction_id && i.customer_id===member.customer_id && i.campaign_id===campaignId))
        throw new Error('原活动和客户时间轴尚未核对一致。');
      if (body.next?.kind==='existing' || body.next?.kind==='new'){
        const task=detail.followups.find(t=>t.id===saved?.followup_id && t.customer_id===member.customer_id);
        if(!task || saved.followup_id!==review.followup_id ||
          (body.next.kind==='existing' && saved.followup_id!==body.next.id) ||
          (body.next.kind==='new' && (task.external_sync_allowed!==false || task.interaction_id!==saved.interaction_id ||
            task.title!==body.next.title || !sameDeadline(task.due_at,body.next.due_at))))
          throw new Error('关联的回访待办尚未读回。');
      }
      if (body.next?.kind==='campaign'){
        const destination=body.next.campaign_id;
        if(review.next?.kind!=='campaign' || review.next.campaign_id!==destination ||
          !list.find(c=>c.id===destination)?.members.some(m=>m.customer_id===member.customer_id))
          throw new Error('下一场名单尚未核实。');
      }
      if (body.next?.kind==='event' && (review.next?.kind!=='event' ||
        review.next.event_binding.event_uid!==body.next.event_binding.event_uid ||
        review.next.event_binding.calendar_id!==body.next.event_binding.calendar_id ||
        (review.next.event_binding.recurrence_id??null)!==(body.next.event_binding.recurrence_id??null)))
        throw new Error('原日程实例尚未核实。');
      await reload();close();
    } catch(e) {
      if (!saved && e instanceof ApiRequestError && e.status<500 && e.status!==408) {
        setPending(undefined);
        if(e.status===409) {setFollowup('');setRetry(v=>v+1);await reload()}
      }
      setError(e instanceof Error?e.message:String(e));
    } finally {lock.current=false;setBusy(false)}
  }

  return <WorkflowPanel title={member.customer_name+' · '+identityHint(member.customer_id,member.customer_phone_last4)+' · 会后沟通'} busy={busy || moving} onClose={close} onSubmit={()=>void save()}
    actions={<>
      <button type="button" className={btn} disabled={busy || moving} onClick={close}>返回</button>
      <button type="submit" className={btnPrimary} disabled={busy || blocked}>
        {busy?'正在核对…':receipt?'读回原记录':pending?'按原编号重试':'保存会后沟通'}
      </button>
    </>}>
    {pending && !busy && <p className="workflow-warn" role="status">{receipt?'已提交，请读回原记录核对，不要重复新建。':'提交结果待核实，请按原编号重试。'}</p>}
    {member.round2_notes && <p className="workflow-sub">上次判断 · {member.round2_notes}</p>}
    {stale && !pending && <p className="workflow-warn" role="alert">名单已有更新，请核对后再保存。
      <button className={btn} type="button" disabled={moving} onClick={()=>{setEditing(undefined);setVersion(member.updated_at);setRetry(v=>v+1);setFollowup('')}}>载入最新版本</button>
    </p>}
    <fieldset className="workflow-fields" disabled={busy || moving || !!pending}>
      <label>客户原话
        <textarea value={quote} placeholder="例如，这周时间不方便，下次合适再说" maxLength={20000} rows={3}
          onChange={e=>setQuote(e.target.value)} className={inputCls}/>
      </label>
      <label>顾问判断
        <textarea value={judgment} maxLength={20000} rows={3} onChange={e=>setJudgment(e.target.value)} className={inputCls}/>
      </label>
      <label>本场跟进阶段
        <select className={inputCls} value={stage} onChange={e=>setStage(e.target.value as typeof stage)}>
          <option value="">保留当前阶段</option><option value="round2_qualified">进入二轮</option>
          <option value="nurture">继续维护</option><option value="closed">结束本次机会</option>
        </select>
      </label>
      <label>下一步
        <select className={inputCls} disabled={!!editing} value={choice} onChange={e=>{setChoice(e.target.value as typeof choice);setEvent(null);setError('')}}>
          <option value="none">暂无行动，只留记录</option>
          <option value="existing">沿用已有待办</option>
          <option value="new">新建 CRM 待办</option>
          <option value="campaign">关联下一场活动</option>
          <option value="event">关联原日程</option>
        </select>
      </label>
      {choice==='existing' && <label>选择未完成的待办
        <select className={inputCls} disabled={!!editing} value={followup} onChange={e=>setFollowup(e.target.value)} required>
          <option value="">{!tasks?'正在查找…':tasks.length?'请选择':'没有未完成的待办'}</option>
          {tasks?.map(t=><option key={t.id} value={t.id}>{conflictsWithPreference(t,restriction)?'需改跟进方式 · ':''}{t.title} · {plannedTime(t.due_at)}</option>)}
        </select>
      </label>}
      {choice==='existing' && tasks?.length===0 && <button className={btn} type="button" onClick={()=>setChoice('new')}>改为新建 CRM 待办</button>}
      {choice==='existing' && currentTask && <>
        <p className="workflow-sub">{conflictingTask?'这条待办暂不能沿用，请先核对跟进方式，或改选其他待办。':'保存沟通时只关联这条待办。如需调整时间，请先单独改期。'}</p>
        {taskCard(currentTask,false)}
      </>}
      {choice==='new' && <>
        {!tasks && !loadError && <p className="workflow-sub" role="status">正在核对已有待办…</p>}
        {!!tasks?.length && <details className="workflow-summary" onToggle={e=>{
          if(!e.currentTarget.open && editing)e.currentTarget.open=true;
        }}>
          <summary>已有 {tasks.length} 项待办，先查看</summary>
          {tasks.map(t=>taskCard(t,true))}
          <p className="workflow-sub">仅查看不会更改选择。继续填写下方内容可另建待办。</p>
        </details>}
        <TaskFields draft={draft} change={data=>setDraft({...draft,...data})} restriction={restriction}/>
        {schedule.panel}
        <p className="workflow-sub">只在 CRM 建立，不新增外部提醒。</p>
      </>}
      {choice==='campaign' && <>
        <p className="workflow-sub">仅列出晚于本场、尚未开场且时间已定的场次。已登记的历史关联仍可在成员记录中查看。</p>
        <label>下一场活动
          <select className={inputCls} value={nextCampaign} onChange={e=>setNextCampaign(e.target.value)} required>
            <option value="">{available.length?'选择下次活动':'暂无其他可选场次'}</option>
            {available.map(c=><option key={c.id} value={c.id}>
              {c.name} · {beijingTime(c.event_date)||'时间待定'} · {c.id.slice(-5)}
            </option>)}
          </select>
        </label>
        {selected && <p className="workflow-sub">{selected.members.some(m=>m.customer_id===member.customer_id)?'关联下场已有成员。':'将加入下场名单。'}不会自动登记答应或出席。</p>}
      </>}
      {choice==='event' && <>
        <EventLookup onChange={setEvent}/>
        <p className="workflow-sub">只关联选中的工作日历实例，不创建事件或提醒。</p>
      </>}
      {loadError && <p role="alert">待办未能读取 · {loadError} <button type="button" className={btn} onClick={()=>setRetry(v=>v+1)}>重读</button></p>}
    </fieldset>
    {error && <p role="alert" className="crm-error">{error}</p>}
  </WorkflowPanel>;
}
