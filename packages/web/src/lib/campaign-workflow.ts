import type {
  CalendarEntry, Campaign, CampaignListItem, CampaignMember, EventBinding, Followup, InviteReply, MemberReviewInput,
} from '@insurance-crm/shared';

export const responseLabel = {
  invited: '已发邀请', tentative: '待定', accepted: '明确答应', declined: '谢绝本场', withdrawn: '退出本场',
} as const;
export type Answer = InviteReply;
export type Member = CampaignListItem['members'][number];
export type MemberEdit = {
  stage: CampaignMember['stage'];
  invite_result: string;
  invite_reply?: Answer;
  notified_at?: string | null;
};
export type FollowupDraft = { title:string; action_type: Followup['action_type']; day:string; time:string };
export type NextStep = NonNullable<MemberReviewInput['next']>;
export function beijingTime(iso?: string | null) {
  if (!iso) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return '';
  return new Date(time + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
}

/** Convert a datetime-local value that the CRM labels as Beijing time to an ISO instant. */
export function beijingInputToIso(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(trimmed)) return null;
  const date = new Date(`${trimmed.length === 16 ? trimmed + ':00' : trimmed}+08:00`);
  const normalized = Number.isFinite(date.valueOf()) ? beijingTime(date.toISOString()).replace(' ', 'T') : '';
  return Number.isFinite(date.valueOf()) && normalized.slice(0, 16) === trimmed.slice(0, 16)
    ? date.toISOString() : null;
}

export function replySlot(member:Member|undefined, interactionId:string, currentDate?:string|null) {
  const prior=member?.prior_acceptances?.find(p=>p.interaction_id===interactionId);
  if(prior) return '原时段 '+(beijingTime(prior.event_date)||'时间待定');
  if(member?.reply_interaction_id===interactionId && member.invite_reply==='accepted') {
    return '当前时段 '+(beijingTime(currentDate)||'时间待定');
  }
  return '本次答复';
}

export function dueAt(day:string, time:string):string|null {
  if (!day && !time) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('请选择有效日期');
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('请选择有效时间');
  const date = new Date(day + 'T' + (time || '00:00') + ':00+08:00');
  if (!Number.isFinite(+date) || beijingTime(date.toISOString()).slice(0,10)!==day) throw new Error('日期不存在，请重新选择');
  return time ? date.toISOString() : day;
}

export function rescheduledDue(day:string, previous?:string|null, allDay?:boolean|null):string {
  const date=dueAt(day,'');
  if(!date) throw new Error('请选择新的日期');
  if(allDay || !previous || previous.length===10) return date;
  const local=Date.parse(previous)+8*3600_000;
  if(!Number.isFinite(local)) throw new Error('请先核对原待办的时间');
  const time=new Date(local).toISOString().slice(11,23);
  return new Date(date+'T'+time+'+08:00').toISOString();
}

export const actionLabels: Record<Followup['action_type'],string> = {
  call:'回电', invite:'活动邀约', visit:'拜访', policy_review:'保单检视', birthday:'生日服务', other:'其他服务',
};
export const taskTemplates: [string, Followup['action_type']][] = [
  ['回电','call'],['送合同','other'],['保单检视','policy_review'],['补资料','other'],['二次邀约','invite'],
];

export function eventKey(entry: Pick<CalendarEntry,'calendar_id'|'uid'|'recurrence_id'>) {
  return JSON.stringify([entry.calendar_id,entry.uid,entry.recurrence_id ?? null]);
}

export function eventBinding(entry: CalendarEntry, verifiedAt: string | null): EventBinding {
  return {
    calendar_id:entry.calendar_id, event_uid:entry.uid, recurrence_id:entry.recurrence_id ?? null,
    etag:entry.etag, verified_at:verifiedAt,
  };
}

export function activeTasks(tasks:Followup[],customerId:string) {
  return tasks.filter(t=>t.customer_id===customerId && t.status==='open').sort((a,b)=>
    Number(!a.due_at)-Number(!b.due_at) ||
    beijingTime(a.due_at).localeCompare(beijingTime(b.due_at)) || a.id.localeCompare(b.id));
}

export function nextTask(draft:FollowupDraft):NextStep {
  if (!draft.title.trim()) throw new Error('请填写待办标题');
  return {kind:'new', title:draft.title.trim(), action_type:draft.action_type, due_at:dueAt(draft.day,draft.time)};
}

export function needsReconfirmation(member:Member) {
  return !member.invite_reply && !!member.prior_acceptances?.length;
}

function currentInvitation(member:Member) {
  return Boolean(member.invite_reply || member.stage==='invited' || needsReconfirmation(member));
}

export function invited(member:Member) {
  return currentInvitation(member) || member.ever_invited === true;
}

export function mayNeedNotice(member:Member) {
  if (member.invite_reply==='declined' || member.invite_reply==='withdrawn') return false;
  return currentInvitation(member) || !!member.invite_result?.trim();
}

export function groupMember(member:Member) {
  if (member.attendance?.outcome==='attended') return 'attended';
  if (member.attendance?.outcome==='not_attended') return 'missed';
  if (member.invite_reply==='declined' || member.invite_reply==='withdrawn' || member.stage==='screened_out' || member.stage==='closed') return 'out';
  if (member.invite_reply==='accepted') return 'accepted';
  if (currentInvitation(member)) return 'invited';
  return 'candidate';
}
export const lanes = {
  candidate:'筛查中', invited:'等待答复', accepted:'明确答应', attended:'已到场', missed:'未到场', out:'退出与结束',
} as const;

export const filters = {
  all:'全部成员', selected:'入选', invited:'发出邀约', accepted:'明确答应', attended:'实际到场',
  review:'待复盘', pending:'待通知', notified:'已通知', reconfirm:'新时间待确认', unknown:'答复待核',
} as const;
export type RosterFilter=keyof typeof filters;
export function matchMember(member:Member,filter:RosterFilter) {
  switch(filter) {
    case 'all': return true;
    case 'selected': return !['imported','screened_out'].includes(member.stage);
    case 'invited': return invited(member);
    case 'accepted': return member.invite_reply==='accepted';
    case 'attended': return member.attendance?.outcome==='attended';
    case 'review': return member.attendance?.outcome==='attended' && !member.reviews?.length;
    case 'pending': return mayNeedNotice(member) && !member.notified_at;
    case 'notified': return !!member.notified_at;
    case 'reconfirm': return needsReconfirmation(member);
    case 'unknown': return needsReconfirmation(member) || (!!member.invite_result && !member.invite_reply);
  }
}
export function rosterSearch(members:Member[],term:string,filter:RosterFilter) {
  const q=term.trim().toLowerCase();
  return members.filter(m=>matchMember(m,filter) && (!q || m.customer_name.toLowerCase().includes(q) || m.customer_phone_last4?.endsWith(q)));
}

export function scopeChanged(original:Campaign,dayTime:string,status:Campaign['status']) {
  if (status==='cancelled') return original.status!=='cancelled';
  return beijingTime(original.event_date).replace(' ','T')!==dayTime;
}
export function dateFromForm(dayTime:string) {
  if (!dayTime) return null;
  return dueAt(dayTime.slice(0,10),dayTime.slice(11,16));
}
export function outcomeLabel(member:Member) {
  if (needsReconfirmation(member)) return filters.reconfirm;
  return member.invite_reply ? responseLabel[member.invite_reply] : member.stage==='invited' ? '已发邀请' : member.invite_result ? '答复待核' : '未登记答复';
}


export type CancellationItem = {
  campaign:CampaignListItem;
  updateCalendar:boolean;
};
export type CancellationResult = {
  id:string;
  status:'verified'|'blocked'|'unverified'|'not_sent';
  message:string;
};

export function sameScope(before:CampaignListItem, current?:CampaignListItem) {
  if (!current || before.id!==current.id || before.updated_at!==current.updated_at || before.status!==current.status) return false;
  const a=before.event_binding, b=current.event_binding;
  if (a?.event_uid!==b?.event_uid || a?.calendar_id!==b?.calendar_id ||
    a?.recurrence_id!==b?.recurrence_id || a?.etag!==b?.etag || a?.verified_at!==b?.verified_at) return false;
  if (before.members.length!==current.members.length)return false;
  const versions=new Map(current.members.map(m=>[m.id,m.updated_at]));
  return before.members.every(m=>versions.get(m.id)===m.updated_at);
}

export function dayOfWeek(iso:string|null) {
  if(!iso)return '时间待定';
  const local=beijingTime(iso).slice(0,10);
  return local ? '周'+'日一二三四五六'[new Date(local+'T00:00:00Z').getUTCDay()] : '时间待定';
}

export async function applyCancellations(
  items:CancellationItem[], reason:string, source:string,
  port:{
    read:()=>Promise<CampaignListItem[]>;
    save:(id:string,body:{
      status:'cancelled';expected_updated_at:string;
      cancellation_reason:string;cancellation_source:string;sync_destination:'crm_only'|'icloud_calendar';
    })=>Promise<Campaign>;
  },
):Promise<CancellationResult[]> {
  if(!items.length || !reason.trim() || !source.trim())throw new Error('请核对场次、取消原因和决定来源。');
  const requested=new Set(items.map(i=>i.campaign.id));
  if(requested.size!==items.length)throw new Error('同一场次只能选择一次。');
  const results:CancellationResult[]=[];
  let halted=false;
  for(const {campaign,updateCalendar} of items) {
    const {id}=campaign;
    if(halted){
      results.push({id,status:'not_sent',message:'前一场尚未核实，本场未提交。'});
      continue;
    }
    let attempted=false;
    try{
      const current=(await port.read()).find(c=>c.id===id);
      if(!['draft','active'].includes(campaign.status) || !sameScope(campaign,current) ||
        (updateCalendar && !campaign.event_binding?.verified_at)){
        results.push({id,status:'blocked',message:'场次、成员或日历信息已变，本场未提交。'});
        continue;
      }
      attempted=true;
      const saved=await port.save(id,{
        status:'cancelled',expected_updated_at:campaign.updated_at,
        cancellation_reason:reason.trim(),cancellation_source:source.trim(),
        sync_destination:updateCalendar?'icloud_calendar':'crm_only',
      });
      const found=(await port.read()).find(c=>c.id===id);
      if(!found || saved.id!==id || found.updated_at!==saved.updated_at || found.status!=='cancelled' ||
         found.cancellation_reason!==reason.trim() || found.cancellation_source!==source.trim()){
        throw new Error('原场次尚未核对一致。');
      }
      results.push({id,status:'verified',message:updateCalendar?'CRM 已核实，原日历待核对。':'CRM 已核实，原日历未修改。'});
    }catch(e){
      halted=true;
      results.push({id,status:attempted?'unverified':'not_sent',
        message:(e instanceof Error?e.message:'操作中断。')+(attempted?' 请先核对原记录。':' 本场未提交。')});
    }
  }
  return results;
}

