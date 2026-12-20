import { createHash, randomUUID } from 'node:crypto';
import {
  isNextCampaign, TaskDeadlineSchema, type CallResultInput, type Campaign, type CampaignMember,
  type Followup, type Interaction, type InviteReply
} from '@insurance-crm/shared';
import { ConflictError, NotFoundError, ValidationError } from './store-errors.js';

export type WorkflowReceipt = {
  request_id: string;
  request_hash: string;
  interaction_id: string | null;
  member_ids: string[];
  followup_id: string | null;
};
export type CallLink = { interaction_id: string; campaign_id: string; member_id: string; reply: InviteReply };
export type TaskLink = { interaction_id: string; followup_id: string };
export type CallConfirmation = {
  interaction: Interaction;
  members: CampaignMember[];
  followup?: Followup;
  replayed?: true;
};

export function workflowHash(operation: 'call' | 'task', customerId: string, payload: object) {
  const str = JSON.stringify([operation, customerId, payload], (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
      : v);
  return createHash('sha256').update(str).digest('hex');
}

export function checkWorkflowReplay(prior: WorkflowReceipt, hash: string) {
  if (prior.request_hash !== hash) throw new ConflictError('同一确认编号已用于其他内容，请核对原记录');
}

export function assertPhone(row: Interaction | undefined, customerId: string): Interaction {
  if (!row) throw new NotFoundError('未找到原通话');
  if (row.channel !== 'phone' || row.customer_id !== customerId) throw new ConflictError('原通话与所选客户不匹配');
  return row;
}

// These checks run after receipt lookup, before committing the confirmation.
// Receipt mismatches and existing source calls must never carry this marker.
export class StaleCallChoice extends ConflictError {}
export class InvalidCallChoice extends ValidationError {}
export class MissingCallChoice extends NotFoundError {}

export function ensureExisting(task: Followup | undefined, customerId: string, version?: number): Followup {
  if (!task || task.customer_id !== customerId) throw new InvalidCallChoice('请关联同一客户的原待办');
  if (task.status !== 'open') throw new StaleCallChoice('原待办已结束，请重新核对');
  if (version !== undefined && version !== task.version) throw new StaleCallChoice('原待办已变更，请重新核对');
  return task;
}

export function newMember(campaignId: string, customerId: string): CampaignMember {
  const ts = new Date().toISOString();
  return { id: randomUUID(), campaign_id: campaignId, customer_id: customerId, stage: 'screened_in',
    call_attempts: 0, last_call_at: null, invite_result: null, round2_notes: null,
    notified_at: null, invite_reply: null, created_at: ts, updated_at: ts };
}

export function prepareMember(
  event: Pick<Campaign, 'id' | 'status'> | undefined, previous: CampaignMember | undefined,
  call: Interaction, selected: CallResultInput['members'][number],
) {
  if (!event) throw new MissingCallChoice('未找到指定活动');
  if (event.status !== 'active' && event.status !== 'draft') throw new StaleCallChoice('活动已结束或已取消，请重新核对');
  if (call.outcome === 'no_answer') throw new InvalidCallChoice('未接通不能登记场次答复');
  const expected = selected.expected_updated_at ? new Date(selected.expected_updated_at).toISOString() : null;
  if (expected !== (previous?.updated_at ?? null)) throw new StaleCallChoice('活动成员已变化，请重新核对');
  const member = previous ?? newMember(event.id, call.customer_id);
  const stage = ['screened_in', 'screened_out', 'imported'].includes(member.stage) ? 'invited' as const : member.stage;
  return { ...member, stage, invite_reply: selected.reply,
    updated_at: new Date(Math.max(Date.now(), Date.parse(member.updated_at) + 1)).toISOString() };
}

export function scheduleChanged(before: Campaign, after: Campaign) {
  return before.event_date !== after.event_date || (before.status === 'cancelled') !== (after.status === 'cancelled');
}

export function canTransferTo(source: Campaign, target: Campaign | undefined, expectedDate?: string) {
  if (!target || !isNextCampaign(source, target)) {
    throw new ValidationError('下一场须晚于本场，且有明确的未来开场时间');
  }
  if (expectedDate && Date.parse(expectedDate) !== Date.parse(target.event_date!)) {
    throw new ConflictError('下一场已改期，请重新核对');
  }
}

export function dateOnly(value?: string | null) {
  return !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function verifyDeadline(value?: string | null) {
  if (value != null && !TaskDeadlineSchema.safeParse(value).success) {
    throw new ValidationError('请选择有效日期，或包含时区的具体时间');
  }
}
