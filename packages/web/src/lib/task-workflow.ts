import { customerNumber } from './customer-identity.js';
import type { Customer, Followup, IntakeItem, WorkReminder } from '@insurance-crm/shared';
import { beijingTime, dueAt, rescheduledDue } from './campaign-workflow.js';

export const taskPriorities = { high:'重点', medium:'常规', low:'低优先级' };
export const taskListUrl = 'api/v1/followups?with_customer=1';

export function plannedTime(due?:string|null, zone=false) {
  if (!due) return '未定日期';
  const local=beijingTime(due);
  if (!local) return '时间待核对';
  return local.length===10 ? local+' · 未定时' : local+(zone?' 北京时间':'');
}

export function sameDeadline(a?:string|null,b?:string|null) {
  return (a??null)===(b??null) || (!!a && !!b && a.length>10 && b.length>10 && Date.parse(a)===Date.parse(b));
}

export function timeFields(due?:string|null) {
  const local=beijingTime(due);
  return {day:local.slice(0,10),time:local.slice(11,16)};
}

export function changedDeadline(previous:string|null, day:string, time:string) {
  // Moving only the date must also preserve seconds from imported tasks.
  if(day && time && time===timeFields(previous).time) return rescheduledDue(day,previous);
  return dueAt(day,time);
}

type Owner = Pick<Followup,'customer_id'|'customer_name'|'customer_phone_last4'>;
export function taskOwners(tasks:Owner[]) {
  const groups=new Map<string, Set<string>>();
  const key=(t:Owner)=>JSON.stringify([t.customer_name,t.customer_phone_last4??'']);
  for (const t of tasks) {
    const group=groups.get(key(t))??new Set<string>();
    group.add(t.customer_id);
    groups.set(key(t),group);
  }
  return (t:Owner, includeName=true) => {
    const group=groups.get(key(t))!;
    const parts=includeName?[t.customer_name || '客户待核对']:[];
    if(t.customer_phone_last4)parts.push('尾号 '+t.customer_phone_last4);
    if(t.customer_id && (!t.customer_phone_last4 || group.size>1)) {
      // Show extra digits only if the usual six are also identical.
      parts.push(customerNumber(t.customer_id, group));
    }
    return parts.join(' · ') || '暂无号码';
  };
}

// One matching customer can have already finished their last task. Count
// collisions across both result groups even when only one task is open.
export function searchTaskOwners(customers:Pick<Customer,'id'|'name'|'primary_phone'>[],tasks:Followup[]) {
  const people=customers.map(c=>({customer_id:c.id,customer_name:c.name,
    customer_phone_last4:c.primary_phone?.replace(/\D/g,'').slice(-4) || null}));
  return {people,owner:taskOwners([...people,...tasks])};
}

export type TaskRow = {
  id:string; title:string; due:string|null; done:boolean; person:string|null;
  owner?:string; crm?:Followup; native?:WorkReminder;
};
export function workTasks(server:Followup[],reminders:WorkReminder[]):TaskRow[] {
  const owner=taskOwners(server);
  const byId=new Map(server.map(t=>[t.id,t]));
  const byNative=new Map(server.filter(t=>t.icloud_reminder_id).map(t=>[t.icloud_reminder_id,t]));
  const used=new Set<string>();
  const rows:TaskRow[]=reminders.map(native=>{
    const crm=(native.followup_id && byId.get(native.followup_id)) || byNative.get(native.id);
    if(crm)used.add(crm.id);
    return {id:'apple:'+native.id, title:native.title, due:native.due_at, done:native.completed,
      person:crm?.customer_id ?? native.customer_id, owner:crm && owner(crm), crm, native};
  });
  for (const crm of server) {
    if (used.has(crm.id) || crm.status==='cancelled') continue;
    rows.push({id:'crm:'+crm.id, title:crm.title, due:crm.due_at, done:crm.status==='done',
      person:crm.customer_id, owner:owner(crm), crm});
  }
  return rows;
}

export function taskDifference({native,crm}:TaskRow) {
  if(!native || !crm) return '';
  if(crm.status==='cancelled') return 'CRM 已取消';
  if(native.completed!==(crm.status==='done')) {
    return native.completed ? 'iCloud 已完成，CRM 未完成' : 'iCloud 未完成，CRM 已完成';
  }
  if(!sameDeadline(native.due_at,crm.due_at)) return '计划时间不同，CRM 为 '+plannedTime(crm.due_at);
  return '';
}

export type ReminderAction={original:WorkReminder;owner?:string};
export function matchesReminderPreview({original}:ReminderAction, item:IntakeItem) {
  const before=item.before;
  return item.destination==='icloud_reminder' && item.operation==='update' && item.target_id===original.id &&
    (item.linked_followup?.id??null)===original.followup_id && item.linked_followup?.version===original.followup_version &&
    item.title===original.title && item.body===original.notes &&
    !!before && before.title===original.title && before.body===original.notes &&
    sameDeadline(before.due_at,original.due_at) && before.status===(original.completed?'done':'open');
}

export function taskLock({crm,native}:TaskRow,crmLive:boolean,nativeLive:boolean) {
  if (crm?.icloud_reminder_id && !native) return '原 iCloud 提醒尚未读到';
  if ((crm && !crmLive) || (native && !nativeLive)) return '当前仅供查看，请刷新核对';
  if (native && (native.followup_id || crm) && (!crm || native.followup_id!==crm.id ||
      native.customer_id!==crm.customer_id || crm.icloud_reminder_id!==native.id ||
      (native.followup_version!==undefined && native.followup_version!==crm.version))) return '原提醒关联已变化，请重新核对';
  if (native && (!native.editable || crm?.external_sync_allowed===false || crm?.status==='cancelled')) return '原提醒只读';
  if (crm?.customer_name===null) return '客户档案未读到';
  return '';
}
