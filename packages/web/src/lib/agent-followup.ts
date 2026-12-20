import { conflictsWithPreference, isCallTask, wechatTitle } from '@insurance-crm/shared';
import type { AgentBrief, AgentPlan, AgentProvider, FollowupInterpretation } from '@insurance-crm/shared';
import { beijingTime } from './campaign-workflow.js';
import { dayKey, dayOffset } from './today-date.js';
import type { SessionDraft } from './assistant.js';

// Match a weekday against the conversation's Beijing date. A weekday alone
// cannot select between two events, and a past week must never roll forward.
function eventDay(fragment: string, base: string) {
  const match = /^(本|这|下)?(?:星期|周)([一二三四五六日天])(?:场)?$/.exec(fragment);
  if (!match) return /^\d{4}-\d\d-\d\d$/.test(fragment) ? fragment : undefined;
  const target = '一二三四五六日'.indexOf(match[2].replace('天', '日')) + 1;
  const diff = target - (new Date(base + 'T00:00:00Z').getUTCDay() || 7);
  if (!match[1] && diff < 0) return;
  return dayOffset(base, diff + (match[1] === '下' ? 7 : 0));
}

export function prepareFollowup(brief: AgentBrief, suggestion: FollowupInterpretation, provider: AgentProvider,
  previous?: SessionDraft, now = new Date()): SessionDraft {
  const occurred = previous?.plan.call?.occurred_at || previous?.occurredAt;
  const day = dayKey(occurred || now);
  const plan: AgentPlan = { text: suggestion.text };
  if (suggestion.outcome) {
    plan.call = {
      outcome: suggestion.outcome, occurred_at: occurred || '', time_precision: 'minute',
      source_call_id: previous?.plan.call?.source_call_id ?? crypto.randomUUID(),
    };
  }
  const pending: FollowupInterpretation['replies'] = [];
  for (const reply of suggestion.replies) {
    const dayOfEvent = eventDay(reply.event, day);
    const matches = brief.campaigns.filter(c => c.related === true &&
      (c.status === 'active' || c.status === 'draft') &&
      (dayOfEvent ? beijingTime(c.event_date).slice(0,10) === dayOfEvent : c.name === reply.event));
    const match = matches.length === 1 && matches[0];
    if (!match || plan.members?.some(m => m.campaign_id === match.campaign_id)) {
      pending.push(reply);
    } else {
      (plan.members ??= []).push({ campaign_id: match.campaign_id, reply: reply.reply });
    }
  }
  const next = suggestion.next;
  if (next) {
    const callback = isCallTask(next) || /回电|回访|打给|打电话/.test(next.title);
    const matches = brief.followups.filter(t => !conflictsWithPreference(t,brief.restriction) &&
      (t.title === next.title || (callback && t.action_type === 'call')));
    const sameTime = matches.filter(t => next.due_at && beijingTime(t.due_at) === beijingTime(next.due_at));
    if (callback && brief.restriction) {
      if(next.kind === 'new' && brief.restriction.includes('仅微信'))
        plan.next = { kind:'new', action_type:'other', title:wechatTitle(next.title), due_at:next.due_at };
    } else if (next.kind === 'new') {
      if (!sameTime.length && !matches.some(t => t.title === next.title && !next.due_at)) {
        plan.next = { kind:'new', title:next.title, due_at:next.due_at, action_type:callback ? 'call' : 'other' };
      } else if (sameTime.length === 1 && plan.call) {
        plan.next = { kind:'existing', id:sameTime[0].id };
      }
    } else if (matches.length === 1) {
      if (next.kind === 'existing' && plan.call && (!next.due_at || sameTime.length)) {
        plan.next = {kind:'existing', id:matches[0].id};
      } else if (next.kind === 'reschedule' && next.due_at && !sameTime.length) {
        plan.next = {kind:'reschedule', id:matches[0].id, due_at:next.due_at};
      }
    }
  }
  return { plan, requestId:crypto.randomUUID(), agent:{provider, day, suggestion, pending, checkNext:!!next && !plan.next} };
}

export function followupProblem(draft?: SessionDraft) {
  if (!draft?.agent) return '请先让 Agent 整理跟进原话。';
  if (draft.plan.call?.occurred_at && dayKey(draft.plan.call.occurred_at) !== draft.agent.day)
    return '通话日期已变，请按实际通话日期重新整理。';
  if (draft.agent.pending.length || draft.agent.checkNext)
    return '请核对尚未明确的场次或待办。';
  return '';
}
