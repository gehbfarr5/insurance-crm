import { createHash, randomUUID } from 'node:crypto';
import {
  businessDay, isFutureCall, phoneRestriction, type AgentBrief, type AgentCandidate, type AgentContact,
  type AgentTask, type AgentToolSchemas, type CampaignListItem, type Customer, type Followup, type Interaction,
} from '@insurance-crm/shared';
import type { z } from 'zod';
import type { CrmStore, Customer360 } from './store.js';
import { AgentJournal, allowed, owner, type AgentScope, type Selection } from './agent-journal.js';
import { effectiveContact } from './desk-facts.js';
import { ConflictError, NotFoundError, ValidationError } from './store-errors.js';

type Profile=Pick<Customer,'id'|'name'|'primary_phone'|'version'|'tags'>;
const actions:Record<Followup['action_type'],string>={
  call:'回电', invite:'活动邀约', visit:'拜访', policy_review:'保单检视', birthday:'生日服务', other:'其他跟进',
};
const outcomes:Record<Interaction['outcome'],string>={
  connected:'已接通',no_answer:'未接',invited:'已发出邀请',rejected:'拒绝本次',attended:'已到场',
  not_attended:'未到场',followed_up:'已跟进',messaged:'已发留言',
};
const time=(due:string|null)=>due ? Date.parse(due.length===10 ? due+'T00:00:00+08:00' : due) : Infinity;
const byDue=(a:Followup,b:Followup)=>time(a.due_at)-time(b.due_at) || a.id.localeCompare(b.id);
const suffix=(c:Profile)=>c.primary_phone?.replace(/\D/g,'').slice(-4) || null;
export function identityMark(c:Profile){
  return createHash('sha256').update(JSON.stringify([c.id,c.version,c.name,c.primary_phone])).digest('hex');
}
function reference(s:AgentScope,c:Profile):Selection {
  return {id:randomUUID(),owner:owner(s),customer_id:c.id,identity_mark:identityMark(c),
    expires_at:new Date(Date.now()+15*60_000).toISOString()};
}
export function candidate(s:AgentScope,c:Profile,r:Selection):AgentCandidate {
  const firstLetter=c.name.trim().match(/^[\p{L}]/u)?.[0] ?? '';
  return {selection_id:r.id,expires_at:r.expires_at,phone_last4:suffix(c),
    name:s.external ? firstLetter+'＊＊' : c.name,...(!s.external ? {customer_id:c.id} : {})};
}
function task(f:Followup,c:AgentCandidate,external:boolean,restriction:string|null):AgentTask {
  return {id:f.id,action_type:f.action_type,title:external ? actions[f.action_type] : f.title,
    ...(!external ? {priority:f.priority,linked_reminder:!!f.icloud_reminder_id,
      customer_id:c.customer_id,phone_last4:c.phone_last4,phone_restriction:restriction}:{}),
    due_at:f.due_at,selection_id:c.selection_id,name:c.name,status:'open',source:'crm',expires_at:c.expires_at};
}
export function contact(i:Interaction,external=false):AgentContact {
  return {id:i.id,occurred_at:i.occurred_at,channel:i.channel,outcome:i.outcome,
    summary:external ? outcomes[i.outcome] : i.summary};
}

export class AgentCustomers {
  constructor(private readonly store:CrmStore,private readonly journal:AgentJournal){}
  private async shortlist(s:AgentScope,profiles:Profile[]) {
    const rows=profiles.map(c=>reference(s,c));
    await this.journal.remember(rows);
    return profiles.map((c,i)=>candidate(s,c,rows[i]));
  }
  async find(s:AgentScope,input:z.infer<typeof AgentToolSchemas.find_customers>) {
    // A form of address (e.g. 陈女士) narrows the candidates only. The advisor still chooses the person.
    const typed=input.query?.toLowerCase();
    const query=typed?.replace(/^([\p{Script=Han}]{1,3})(女士|先生)$/u,'$1');
    if(input.customer_id && s.external)throw new ValidationError('请使用姓名或号码尾号查找客户');
    if(query && /^\d+$/.test(query) && query.length!==4)throw new ValidationError('请仅提供号码末四位');
    // Never match on free text, medical details, notes or addresses. A broad CRM
    // search must not be used as a predicate for this restricted projection.
    const rows=await this.store.withDeskSnapshot(async reader=>reader.candidates({},new Date(),true));
    const result=rows.filter(c=>allowed(s,c.id) && (!input.exclude_paused || !phoneRestriction({...c,status:'active'})) &&
      (query ? (/^\d{4}$/.test(query) ? suffix(c)===query : typed!==query ? c.name.toLowerCase().startsWith(query) : c.name.toLowerCase().includes(query)) : c.id===input.customer_id));
    result.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN') || a.id.localeCompare(b.id));
    return {total:result.length,items:await this.shortlist(s,result.slice(0,5))};
  }
  async detail(s:AgentScope,id:string) {
    if(!allowed(s,id))throw new NotFoundError('未找到有效客户');
    const d=await this.store.getCustomer360(id);
    if(d.customer.status!=='active')throw new NotFoundError('未找到有效客户');
    return d;
  }
  async selected(s:AgentScope,id:string) {
    const selection=await this.journal.selection(s,id);
    const detail=await this.detail(s,selection.customer_id);
    if(selection.identity_mark!==identityMark(detail.customer))throw new ConflictError('客户资料已变化，请重新选择客户');
    return {selection,detail};
  }
  async brief(s:AgentScope,d:Customer360,events:CampaignListItem[],selection?:Selection):Promise<AgentBrief> {
    const c=d.customer;
    const person=selection ? candidate(s,c,selection) : (await this.shortlist(s,[c]))[0];
    // The 360 panel returns only its first page. A string of missed calls must
    // not hide the last effective contact. Read only this person's history.
    const timeline=d.interactions.length<20 ? d.interactions :
      (await this.store.listRecentInteractionsByCustomerIds([c.id],Number.MAX_SAFE_INTEGER)).get(c.id)??[];
    const now=Date.now();
    const recent=[...timeline].sort((a,b)=>Date.parse(b.occurred_at)-Date.parse(a.occurred_at) || b.id.localeCompare(a.id));
    const attempt=recent.find(i=>i.channel==='phone' && !isFutureCall(i.occurred_at));
    const last=recent.find(i=>Date.parse(i.occurred_at)<=now && effectiveContact(i));
    const campaigns=events.flatMap(event=>{
      const m=event.members.find(row=>row.customer_id===c.id);
      if(!m && (s.external || !['active','draft'].includes(event.status)))return [];
      return [{campaign_id:event.id,related:!!m,name:s.external ? '平台会 · '+event.id.slice(-6) : event.name,
        ...(!s.external && !m?.invite_reply && m?.prior_acceptances?.length ? {needs_reconfirmation:true}:{}),
        event_date:event.event_date,status:event.status,reply:m?.invite_reply??null,attendance:m?.attendance?.outcome??null}];
    });
    const open=d.followups.filter(f=>f.status==='open').sort(byDue);
    return {...person,read_at:new Date(now).toISOString(),restriction:phoneRestriction(c),
      last_attempt:attempt?contact(attempt,s.external):null,last_contact:last?contact(last,s.external):null,
      campaigns,followups:open.map(f=>task(f,person,s.external,phoneRestriction(c))),
      coverage:'保顾时间轴共 '+timeline.length+' 条，'+
        (recent.length?'自 '+businessDay(new Date(recent.at(-1)!.occurred_at))+' 起。':'暂无记录。')+
        (attempt && Date.parse(attempt.occurred_at)>now?'电话记录时间晚于当前时间，请核对。':'')+
        '未完成待办 '+open.length+' 项。'+(s.external?'仅列相关场次，原文请在保顾核对。':'包含可邀约场次。')};
  }
  async open(s:AgentScope,input:z.infer<typeof AgentToolSchemas.open_followups>) {
    const chosen=input.selection_id ? await this.selected(s,input.selection_id) : undefined;
    const tasks=chosen ? chosen.detail.followups : await this.store.listFollowups({status:'open'});
    const active=chosen ? [chosen.detail.customer] :
      await this.store.withDeskSnapshot(reader=>reader.candidates({address_query:input.address_query},new Date(),true));
    const region=input.address_query?.toLowerCase();
    const profiles=new Map(active.filter(c=>allowed(s,c.id) && (!region || c.address?.toLowerCase().includes(region)) &&
      (!input.exclude_paused || !phoneRestriction({...c,status:'active'}))).map(c=>[c.id,c]));
    const matching=tasks.filter(f=>{
      if(!profiles.has(f.customer_id) || f.status!=='open' || (input.action_type && f.action_type!==input.action_type))return false;
      if(!input.from || !input.through)return true;
      if(!f.due_at)return false;
      const day=f.due_at.length===10?f.due_at:businessDay(new Date(f.due_at));
      return day>=input.from && day<=input.through;
    }).sort(byDue);
    const page=matching.slice(0,20);
    const ids=[...new Set(page.map(f=>f.customer_id))];
    const people=chosen ? [candidate(s,chosen.detail.customer,chosen.selection)] :
      await this.shortlist(s,ids.map(id=>profiles.get(id)!));
    return {total:matching.length,items:page.map(f=>task(f,people[ids.indexOf(f.customer_id)],s.external,
      phoneRestriction({...profiles.get(f.customer_id)!,status:'active'})))};
  }
}
