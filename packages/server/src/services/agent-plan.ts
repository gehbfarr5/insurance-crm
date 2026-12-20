import { phoneRestriction, isFutureCall, conflictsWithPreference } from '@insurance-crm/shared';
import type { AgentContact, AgentPlan, AgentReceipt, CallResultInput, CampaignListItem, Followup } from '@insurance-crm/shared';
import { contact } from './agent-customers.js';
import type { ProposalRecord, Snapshot } from './agent-journal.js';
import type { ActorContext, CrmStore, Customer360 } from './store.js';
import { ConflictError, NotFoundError, ValidationError } from './store-errors.js';

function sameDue(a?:string|null,b?:string|null) {
  return (a??null)===(b??null) || (!!a && !!b && a.length>10 && b.length>10 && Date.parse(a)===Date.parse(b));
}

export function validPlan(plan:AgentPlan,detail:Customer360,events:CampaignListItem[],external:boolean) {
  if (plan.call && isFutureCall(plan.call.occurred_at)) throw new ValidationError('实际通话时间在未来，请改为预约');
  const restriction = phoneRestriction(detail.customer);
  if (restriction && plan.call && !plan.call.interaction_id)
    throw new ValidationError(restriction+'，请从登记通话说明来源后补记');
  if (restriction && plan.next?.kind==='new' && (conflictsWithPreference(plan.next,restriction) || !plan.next.action_type))
    throw new ValidationError(restriction+'，请改为合适的跟进方式');
  const members=plan.members??[];
  if(members.length && (!plan.call || plan.call.outcome==='no_answer'))throw new ValidationError('须先核对已接通的原通话才能登记场次答复');
  if(new Set(members.map(m=>m.campaign_id)).size!==members.length)throw new ValidationError('同一场次只能登记一次答复');
  for(const item of members) {
    const event=events.find(c=>c.id===item.campaign_id);
    if(!event || !['active','draft'].includes(event.status) ||
      (external && !event.members.some(m=>m.customer_id===detail.customer.id)))throw new ValidationError('请重新选择可用的关联场次');
  }
  const next=plan.next;
  if(!next)return;
  if(next.kind==='existing' && !plan.call)throw new ValidationError('沿用待办需要关联本次通话');
  if(next.kind!=='new'){
    const original=detail.followups.find(t=>t.id===next.id && t.status==='open');
    if(!original)throw new ValidationError('请重新选择同一客户的未完成待办');
    if(conflictsWithPreference(original,restriction))
      throw new ValidationError(restriction+'，请先在待办中核对跟进方式');
    if(next.kind==='reschedule' && original.icloud_reminder_id)throw new ValidationError('已关联 iCloud，请打开原待办核对提醒后改期');
    if(next.kind==='reschedule' && sameDue(original.due_at,next.due_at))throw new ValidationError('待办时间未变更，请核对原任务');
  }
}

export type Review = {snapshot?:Snapshot;candidates?:AgentContact[];message:string};
export async function inspectPlan(store:CrmStore,plan:AgentPlan,detail:Customer360,events:CampaignListItem[]):Promise<Review> {
  try {validPlan(plan,detail,events,false);}
  catch(error){if(error instanceof ValidationError)return {message:error.message}; throw error;}
  const {call,next}=plan;
  const customer=detail.customer;
  const snapshot:Snapshot={members:[],campaignVersions:[]};
  for(const item of plan.members??[]){
    const event=events.find(c=>c.id===item.campaign_id)!;
    const member=event.members.find(m=>m.customer_id===customer.id);
    snapshot.campaignVersions.push(event.updated_at);
    snapshot.members.push({...item,expected_updated_at:member?.updated_at??null});
  }
  if(next?.kind==='new'){
    const duplicate=detail.followups.some(f=>f.status==='open' && f.title.trim()===next.title &&
      f.action_type===(next.action_type??'call') && sameDue(f.due_at,next.due_at));
    if(duplicate)return {message:'已有相同的未完成待办，请沿用原任务或移除新增项。'};
  }else if(next)snapshot.taskVersion=detail.followups.find(f=>f.id===next.id)!.version;

  if(!call)return {snapshot,message:'将保存客户备忘'+(next?'及所选待办变更':'')+'，仅更新 CRM。'};
  if(!customer.primary_phone)return {message:'缺少可核对的号码，请先核实客户或改为客户备忘。'};
  const check=await store.previewCallIntake({phone:customer.primary_phone,occurred_at:call.occurred_at,
    source_call_id:call.source_call_id,time_precision:call.time_precision??'minute'});
  if(check.customer?.id!==customer.id)return {message:'号码归属不唯一，请核对客户和号码后再登记。'};
  const matches=check.status==='already_recorded'?[check.interaction]:check.status==='needs_review'?check.candidates??[]:[];
  const candidates:AgentContact[]=matches.map(row=>{
    const found=detail.interactions.find(i=>i.id===row.id);
    return found ? contact(found) : {id:row.id,occurred_at:row.occurred_at,channel:'phone',outcome:row.outcome,summary:'原通话'};
  });
  const target=call.interaction_id ? matches.find(i=>i.id===call.interaction_id) :
    check.status==='already_recorded' ? check.interaction : undefined;
  if(!target && (check.status!=='ready' || call.interaction_id))return {candidates,message:candidates.length
    ?'同一时段已有通话，请选择原记录或更正实际时间。':'来源编号或通话时间不符，请先核对原记录。'};
  if(!target)return {snapshot,message:'将登记一通电话及所选关联，仅更新 CRM。'};
  if(target.outcome!==call.outcome)return {candidates,message:'通话结果与原记录不符，请核对原通话，不能覆盖原结果。'};
  const original=detail.interactions.find(i=>i.id===target.id) ??
    (await store.getCustomer360(customer.id,target.id)).interactions.find(i=>i.id===target.id);
  if(!original)return {message:'未能读回原通话，请重新核对。'};
  snapshot.interactionId=target.id;
  snapshot.annotate=original.summary.trim()!==plan.text && !detail.interaction_annotations.some(a=>a.interaction_id===target.id && a.text===plan.text);
  return {snapshot,candidates:[contact(original)],message:'将沿用原通话，不增加通话次数。'+
    (snapshot.annotate?'新原话将作为补充保存。':'原话已记录。')};
}

function requireReadback(ok:unknown) {
  if(!ok)throw new Error('尚未核实保存结果');
}
function verifyNewTask(task:Followup|undefined,plan:AgentPlan) {
  const next=plan.next;
  requireReadback(next?.kind==='new' && task && task.title===next.title && task.action_type===(next.action_type??'call') &&
    task.external_sync_allowed===false && sameDue(task.due_at,next.due_at));
}

// Call, per-event replies and the associated task are one existing CRM transaction.
// Annotation and rescheduling have distinct idempotency keys and separate receipts.
export async function executePlan(store:CrmStore,r:ProposalRecord):Promise<AgentReceipt[]> {
  const {plan,customer_id:customerId}=r.proposal;
  const {call,next}=plan;
  const actor:ActorContext={actorType:'human',actorId:r.advisor,crmOnly:true};
  const ids=r.execution!, snap=r.snapshot!;
  const receipts:AgentReceipt[]=[];
  let step:AgentReceipt['kind']=call?'call':'memo';
  const verified=(kind:AgentReceipt['kind'],id:string,message:string)=>receipts.push({kind,id,message,status:'verified'});
  try{
    if(call) {
      const input:CallResultInput={
        request_id:ids.primary,
        call:snap.interactionId ? {interaction_id:snap.interactionId} :
          {source_call_id:call.source_call_id,occurred_at:call.occurred_at,summary:plan.text,outcome:call.outcome},
        members:snap.members,
        ...(next ? {next:next.kind==='new'?next:{kind:'existing',id:next.id,expected_version:snap.taskVersion!}} : {}),
      };
      const saved=await store.confirmCallResult(customerId,input,actor);
      const id=saved.interaction.id;
      const detail=await store.getCustomer360(customerId,id);
      const original=detail.interactions.find(i=>i.id===id && i.customer_id===customerId && i.channel==='phone');
      requireReadback(original && original.outcome===call.outcome && (snap.interactionId ? id===snap.interactionId :
        original.summary===plan.text && Date.parse(original.occurred_at)===Date.parse(call.occurred_at)));
      verified('call',id,snap.interactionId?'已沿用原通话':'已核实本次通话');
      for(const item of snap.members){
        step='campaign';
        requireReadback(detail.call_links?.some(link=>link.interaction_id===id && link.campaign_id===item.campaign_id &&
          link.reply===item.reply));
        verified('campaign',item.campaign_id,'已核实场次答复');
      }
      if(next){
        step='task';
        const task=detail.followups.find(t=>t.id===saved.followup?.id && t.customer_id===customerId);
        requireReadback(task && detail.followup_links?.some(link=>link.interaction_id===id && link.followup_id===task.id));
        if(next.kind==='new')verifyNewTask(task,plan);else requireReadback(task!.id===next.id);
        verified('task',task!.id,next.kind==='new'?'已核实新增待办':'已关联原待办');
      }
      if(snap.annotate){
        step='annotation';
        await store.appendInteractionAnnotation(id,{request_id:ids.annotation,customer_id:customerId,text:plan.text},actor);
        const after=await store.getCustomer360(customerId,id);
        requireReadback(after.interaction_annotations.some(a=>a.id===ids.annotation && a.interaction_id===id && a.text===plan.text));
        verified('annotation',ids.annotation,'已核实原通话补充');
      }
    }else{
      await store.createMemo({request_id:ids.primary,customer_id:customerId,body:plan.text},actor);
      const [memo]=await store.listMemos({id:ids.primary,customer_id:customerId});
      requireReadback(memo?.id===ids.primary && memo.customer_id===customerId && memo.body===plan.text);
      verified('memo',ids.primary,'已核实客户备忘');
      if(next?.kind==='new'){
        step='task';
        const saved=await store.upsertFollowup({request_id:ids.task,customer_id:customerId,interaction_id:ids.primary,
          title:next.title,due_at:next.due_at,action_type:next.action_type,crm_only:true},actor);
        const task=await store.getFollowup(saved.id);
        requireReadback(task.customer_id===customerId && task.interaction_id===ids.primary);
        verifyNewTask(task,plan);
        verified('task',saved.id,'已核实新增待办');
      }
    }
    if(next?.kind==='reschedule'){
      step='reschedule';
      await store.upsertFollowup({request_id:ids.task,customer_id:customerId,id:next.id,
        expected_version:snap.taskVersion,due_at:next.due_at,crm_only:true},actor);
      const task=await store.getFollowup(next.id);
      requireReadback(task.customer_id===customerId && task.version===snap.taskVersion!+1 && sameDue(task.due_at,next.due_at));
      verified('reschedule',next.id,'已核实原待办改期');
    }
  }catch(error){
    const stale=error instanceof ConflictError || error instanceof ValidationError || error instanceof NotFoundError;
    receipts.push({kind:step,status:stale?'blocked':'needs_review',
      message:stale?'原记录已变化，请核对后处理。':'未取得一致回执，请用原建议核对。'});
  }
  return receipts;
}
