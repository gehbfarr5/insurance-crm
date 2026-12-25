import { conflictsWithPreference, isFutureCall, isWechatTask } from '@insurance-crm/shared';
import { taskTitleField, preferredPlan, channelChange, planLabel, allowsWechat } from '../lib/contact-plan.js';
import type { AgentBrief, AgentContact, AgentPlan, AgentTask, InviteReply } from '@insurance-crm/shared';
import { callLabels, type CallOutcome } from '../lib/call-queue.js';
import { plannedTime, taskPriorities } from '../lib/task-workflow.js';
import { actionLabels, beijingTime, dueAt, responseLabel } from '../lib/campaign-workflow.js';

const channels={phone:'电话',platform_event:'活动',wechat:'微信',in_person_visit:'拜访',policy_review:'保单检视',other:'其他'};
const outcomes={...callLabels,followed_up:'已跟进',messaged:'已发留言',attended:'已到场',not_attended:'未到场'};
export function contactLabel(item:AgentContact|null) {
  return item?[beijingTime(item.occurred_at),channels[item.channel],outcomes[item.outcome],item.summary].filter(Boolean).join(' · '):'未查到记录';
}
function taskParts(task:AgentTask) {
  const channel=planLabel(task);
  const warning=conflictsWithPreference(task,task.phone_restriction) ? '需改跟进方式 · '+task.phone_restriction : '';
  const description=[task.priority && taskPriorities[task.priority], !task.title.startsWith(channel) && channel,
    task.title,task.linked_reminder && '关联 iCloud，改期需核对原提醒'].filter(Boolean).join(' · ');
  return {warning,time:plannedTime(task.due_at),description};
}
export function taskLabel(task:AgentTask) {
  const {warning,time,description}=taskParts(task);
  return [warning,time,description].filter(Boolean).join(' · ');
}
export function AgentTaskLine({task}:{task:AgentTask}) {
  const {warning,time,description}=taskParts(task);
  return <>{warning && warning+' · '}<span className="whitespace-nowrap">{time}</span>{description && ' · '+description}</>;
}

type Next=NonNullable<AgentPlan['next']>;
export function planProblem(plan:AgentPlan, restriction?:string|null) {
  if(!plan.text.trim())return '请补充跟进原话。';
  if(plan.call && isFutureCall(plan.call.occurred_at))return '实际通话时间在未来，请改成预约。';
  if(restriction && plan.call && !plan.call.interaction_id)return restriction+'，补记请从档案说明来源，也可选择「仅记客户备忘」。';
  if(plan.call && !plan.call.occurred_at)return '请选择实际通话时间。';
  if(restriction && plan.next?.kind==='new' && (!plan.next.action_type || conflictsWithPreference(plan.next,restriction)))return restriction+'，请更改跟进方式。';
  if(plan.members?.length && (!plan.call||plan.call.outcome==='no_answer'))return '要登记答复，请先核对已接通的电话。';
  const next=plan.next;
  if(next?.kind==='new'&&!next.title.trim())return '请填写新待办的标题。';
  if(next && next.kind!=='new'&&!next.id)return '请选择要关联的原待办。';
  if(next?.kind==='reschedule'&&!next.due_at)return '请选择改期日期。';
  if(next?.kind==='existing'&&!plan.call)return '关联原待办需先选择通话结果。';
  return '';
}

export function PlanSummary({plan,brief}:{plan:AgentPlan;brief?:AgentBrief}) {
  const next=plan.next;
  const existing=next && next.kind!=='new' ? brief?.followups.find(item=>item.id===next.id) : undefined;
  return <div className="workflow-summary">
    <p>{plan.text}</p>
    <p>{plan.call ? [plan.call.interaction_id?'关联原通话':'核对一通电话',beijingTime(plan.call.occurred_at),callLabels[plan.call.outcome]].join(' · ') : '记入客户备忘'}</p>
    {plan.members?.map(member=>{
      const campaign=brief?.campaigns.find(item=>item.campaign_id===member.campaign_id);
      return <p key={member.campaign_id}>{campaign?[beijingTime(campaign.event_date),campaign.name,campaign.needs_reconfirmation?'新时间待确认':campaign.reply?responseLabel[campaign.reply]:'无原答复'].filter(Boolean).join(' · '):'活动 · '+member.campaign_id.slice(-6)} → {responseLabel[member.reply]}</p>;
    })}
    <p>{!next?'不变更待办':next.kind==='new' ?
      <>新建 · {planLabel({...next,action_type:next.action_type??'call'})} · {next.title} · <span className="whitespace-nowrap">{plannedTime(next.due_at)}</span></> :
      <>{next.kind==='existing'?'关联原待办':'改期'} · {existing?<AgentTaskLine task={existing}/>:'原待办 · '+next.id.slice(-6)}
        {next.kind==='reschedule' && <> · → <span className="whitespace-nowrap">{plannedTime(next.due_at)}</span></>}</>}</p>
  </div>;
}

export function PlanFields({plan,brief,change,candidates=[]}:{
  plan:AgentPlan;brief:AgentBrief;change:(plan:AgentPlan)=>void;candidates?:AgentContact[];
}) {
  const {call,members=[],next}=plan;
  const date=next && next.kind!=='existing' ? beijingTime(next.due_at) : '';
  const title=plan.next?.kind==='new' ? taskTitleField(plan.next) : null;
  const update=(patch:Partial<AgentPlan>)=>change({...plan,...patch});
  function chooseCall(outcome:CallOutcome|'') {
    if(!outcome)update({call:undefined,next:next?.kind==='existing'?undefined:next});
    else update({call:{source_call_id:call?.source_call_id??crypto.randomUUID(),outcome,
      occurred_at:call?.occurred_at??'',time_precision:call?.time_precision??'minute'}});
  }
  function chooseNext(kind:Next['kind']|'') {
    if(kind==='new')update({next:brief.restriction?{kind,...preferredPlan(brief.restriction)}:{kind,title:'',action_type:'call'}});
    else if(kind==='existing')update({next:{kind,id:''}});
    else if(kind==='reschedule')update({next:{kind,id:'',due_at:''}});
    else update({next:undefined});
  }
  function reply(campaign_id:string,value:InviteReply|''){
    const items=members.filter(row=>row.campaign_id!==campaign_id);
    if(value)items.push({campaign_id,reply:value});
    update({members:items});
  }
  return <>
    <label>通话结果
      <select className="crm-field" value={call?.outcome??''} onChange={e=>chooseCall(e.target.value as CallOutcome|'')}>
        <option value="">仅记客户备忘</option>
        {Object.entries(callLabels).map(([id,label])=><option value={id} key={id}>{label}</option>)}
      </select>
    </label>
    {call && <>
      <label>实际通话时间 · 北京时间
        <input type="datetime-local" className="crm-field" value={beijingTime(call.occurred_at).replace(' ','T')}
          onChange={e=>update({call:{...call,interaction_id:undefined,time_precision:'minute',
            occurred_at:e.target.value?e.target.value+':00+08:00':''}})}/>
      </label>
      {!!candidates.length && <label>核对原通话
        <select className="crm-field" value={call.interaction_id??''} onChange={e=>update({call:{...call,interaction_id:e.target.value||undefined}})}>
          <option value="">请选择同一通电话</option>
          {candidates.map(row=><option value={row.id} key={row.id}>{contactLabel(row)}</option>)}
        </select>
      </label>}
      <p className="workflow-sub">如果已有同一通电话，新内容会作为补充保留。一次通话可以关联多场活动。</p>
    </>}
    {!!brief.campaigns.length && <fieldset className="assistant-fields"><legend>各场邀约答复</legend>
      {brief.campaigns.filter(item=>item.status==='active'||item.status==='draft').map(item=><label key={item.campaign_id}>
        {[beijingTime(item.event_date),item.name,item.reply?'原答复 '+responseLabel[item.reply]:''].filter(Boolean).join(' · ')}
        <select className="crm-field" value={members.find(row=>row.campaign_id===item.campaign_id)?.reply??''}
          onChange={e=>reply(item.campaign_id,e.target.value as InviteReply|'')}>
          <option value="">保持原状</option>
          {Object.entries(responseLabel).map(([id,label])=><option key={id} value={id}>{label}</option>)}
        </select>
      </label>)}
      <p className="workflow-sub">答应参加与实际到场分开登记。此处只记录答复。</p>
    </fieldset>}
    {call && isFutureCall(call.occurred_at) && <button type="button" className="crm-link"
      onClick={()=>update({call:undefined,members:[],next:{kind:'new',...preferredPlan(brief.restriction),due_at:call.occurred_at}})}>
      转为预约 · 保留原话，不记通话和场次答复
    </button>}
    {members.filter(row=>!brief.campaigns.some(item=>item.campaign_id===row.campaign_id && (item.status==='active'||item.status==='draft'))).map(row=>
      <p key={row.campaign_id} className="workflow-warn">未查到活动 · {responseLabel[row.reply]} <button type="button" className="crm-link" onClick={()=>reply(row.campaign_id,'')}>移除此项</button></p>)}
    <label>下一步
      <select className="crm-field" value={next?.kind??''} onChange={e=>chooseNext(e.target.value as Next['kind']|'')}>
        <option value="">不变更待办</option>
        <option value="existing" disabled={!call||!brief.followups.length}>关联原待办 · 保留时间</option>
        <option value="reschedule" disabled={!brief.followups.some(t=>!t.linked_reminder)}>原待办改期</option>
        <option value="new">新建待办</option>
      </select>
    </label>
    {!!brief.followups.length && brief.followups.every(t=>t.linked_reminder) &&
      <small className="workflow-sub">原待办均关联了 iCloud。请到待办详情核对原提醒后改期。</small>}
    {next?.kind==='new' && title ? <>
      <label>{title.wechat?'微信跟进内容 · 可选':'待办标题'}<input className="crm-field" value={title.value} maxLength={title.maxLength} onChange={e=>update({next:{...next,title:title.write(e.target.value)}})}/></label>
      <label>服务类型<select className="crm-field" value={isWechatTask(next)?'wechat':next.action_type??'call'} onChange={e=>update({next:{...next,...channelChange(e.target.value,next.title)}})}>
        {allowsWechat(brief.restriction) && <option value="wechat">微信</option>}
        {Object.entries(actionLabels).map(([id,label])=><option disabled={!!brief.restriction && id==='call'} value={id} key={id}>{label}</option>)}
      </select></label>
    </> : next && next.kind!=='new' && <label>原待办
      <select className="crm-field" value={next.id} onChange={e=>{
        const id=e.target.value;
        const task=brief.followups.find(f=>f.id===id);
        update({next:next.kind==='reschedule'?{...next,id,due_at:task?.due_at??''}:{...next,id}});
      }}>
        <option value="">请选择未完成待办</option>
        {brief.followups.map(item=><option disabled={(next.kind==='reschedule' && item.linked_reminder) || conflictsWithPreference(item,brief.restriction)} value={item.id} key={item.id}>{taskLabel(item)}</option>)}
      </select>
    </label>}
    {next && next.kind!=='existing' && <div className="workflow-date">
      <label>{next.kind==='reschedule'?'改至':'计划日期'}<input type="date" className="crm-field" value={date.slice(0,10)}
        onChange={e=>update({next:next.kind==='new' && !e.target.value ? {...next,due_at:null} :
          {...next,due_at:e.target.value?dueAt(e.target.value,date.slice(11))!:''}})}/></label>
      <label>北京时间 · 可选<input type="time" className="crm-field" disabled={!date} value={date.slice(11)}
        onChange={e=>update({next:{...next,due_at:dueAt(date.slice(0,10),e.target.value)!}})}/></label>
    </div>}
  </>;
}
