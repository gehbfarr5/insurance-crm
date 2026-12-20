import { conflictsWithPreference, type Followup, type UpsertFollowupInput } from '@insurance-crm/shared';
import { api, req } from '../api.js';
import { preferredPlan } from './contact-plan.js';
import { sameDeadline } from './task-workflow.js';
import type { CallDraft } from './call-queue.js';

export function appointmentRequest(d:CallDraft, restriction?:string|null): UpsertFollowupInput {
  if (!d.person || d.interactionId) throw new Error('请核对预约客户。');
  if (d.appointment) {
    if (!conflictsWithPreference(d.appointment, restriction)) return d.appointment;
    return {
      ...d.appointment,
      ...preferredPlan(restriction),
      due_at: d.appointment.due_at || d.occurred,
      notes: d.appointment.notes ?? (d.summary.trim() || null),
    };
  }
  return { request_id:crypto.randomUUID(), customer_id:d.person.id, crm_only:true,
    ...preferredPlan(restriction), due_at:d.occurred, notes:d.summary.trim() || null, priority:'medium' };
}
export async function saveAppointment(payload:UpsertFollowupInput) {
  const row=await req<Followup & {replayed?:boolean}>('api/v1/followups',{method:'POST',body:JSON.stringify(payload)});
  const detail=await api.getCustomer360(payload.customer_id);
  const saved=detail.followups.find(t=>t.id===row.id && t.customer_id===payload.customer_id);
  if (!saved || row.customer_id!==payload.customer_id || saved.interaction_id || saved.icloud_reminder_id ||
      (!row.replayed && (!sameDeadline(saved.due_at,payload.due_at) || saved.title!==payload.title ||
        saved.action_type!==payload.action_type || saved.notes!==payload.notes))) {
    throw new Error('预约已提交，尚未读回一致的原待办。');
  }
  return saved;
}
