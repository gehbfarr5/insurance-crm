import {
  allowsWechat,
  phoneRestriction,
  type CampaignListItem,
  type DeskCustomer,
  type WechatTouchScenario,
} from '@insurance-crm/shared';
import { MessageCircle } from 'lucide-react';
import type { Customer360Response } from '../api.js';
import { beijingTime, outcomeLabel } from '../lib/campaign-workflow.js';
import { fmtMoney, OUTCOME_LABEL, relTime } from '../lib/format.js';
import { plannedTime } from '../lib/task-workflow.js';
import { badgeCls, btn } from '../lib/ui.js';

function stripSyncBlocks(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/\[#CRM-BEGIN\][\s\S]*?\[#CRM-END\]/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('[#FUP:'))
    .join(' · ');
}

function isWithinDays(iso: string | null | undefined, days: number): boolean {
  if (!iso) return false;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts <= days * 86_400_000 && ts <= Date.now() + 2 * 60_000;
}

export interface PreCallBriefProps {
  customer: Pick<
    DeskCustomer,
    | 'id'
    | 'name'
    | 'gender'
    | 'birthday'
    | 'age_override'
    | 'age'
    | 'address'
    | 'status'
    | 'tags'
    | 'primary_phone'
    | 'visit_priority'
    | 'policy_total'
    | 'total_premium'
    | 'call_count'
    | 'last_call_at'
    | 'last_call_outcome'
    | 'last_call_summary'
    | 'ever_rejected'
    | 'consecutive_no_answer'
    | 'last_wechat_at'
    | 'wechat_count'
    | 'manual_summary'
  >;
  detail?: Customer360Response | null;
  campaigns?: CampaignListItem[];
  mode?: 'drawer' | 'compact';
  onWechatTouch?: (scenario?: WechatTouchScenario) => void;
}

export function PreCallBrief({
  customer,
  detail,
  campaigns,
  mode = 'drawer',
  onWechatTouch,
}: PreCallBriefProps) {
  const contact = detail?.customer ?? customer;
  const restriction = phoneRestriction(contact);
  const canWechat = allowsWechat(restriction);
  const policies = detail?.policies ?? [];
  const policyTotal = detail ? policies.length : customer.policy_total;
  const isOrphan = policies.some((p) => p.is_orphan_policy);
  const topProduct = policies.find((p) => p.product_name)?.product_name ?? null;
  const streak = customer.consecutive_no_answer ?? 0;
  const recent7d = isWithinDays(customer.last_call_at, 7);

  const lastInteraction = detail?.interactions?.find(
    (it) => !it.record_kind && it.summary.trim().length > 0,
  );
  const latestNote =
    customer.last_call_summary?.trim() ||
    lastInteraction?.summary?.trim() ||
    stripSyncBlocks(contact.manual_summary) ||
    '';

  const openTask = detail?.followups
    ?.filter((f) => f.status === 'open')
    .sort((a, b) => {
      if (!a.due_at && !b.due_at) return 0;
      if (!a.due_at) return 1;
      if (!b.due_at) return -1;
      return a.due_at.localeCompare(b.due_at);
    })[0];

  const latestCampaign = campaigns
    ?.filter((c) => c.members.some((m) => m.customer_id === customer.id))
    .sort((a, b) => (b.event_date ?? b.updated_at).localeCompare(a.event_date ?? a.updated_at))[0];
  const latestMember = latestCampaign?.members.find((m) => m.customer_id === customer.id);

  const wechatCount =
    customer.wechat_count ??
    detail?.interactions?.filter((it) => it.channel === 'wechat' && !it.record_kind).length ??
    0;
  const lastWechatAt =
    customer.last_wechat_at ??
    detail?.interactions?.find((it) => it.channel === 'wechat' && !it.record_kind)?.occurred_at ??
    null;

  const taskOverdue = openTask?.due_at
    ? beijingTime(openTask.due_at).slice(0, 10) < beijingTime(new Date().toISOString()).slice(0, 10)
    : false;
  const taskToday = openTask?.due_at
    ? beijingTime(openTask.due_at).slice(0, 10) === beijingTime(new Date().toISOString()).slice(0, 10)
    : false;

  const policyParts = [
    policyTotal > 0 ? `${policyTotal} 张保单` : '暂无保单记录',
    contact.total_premium ? fmtMoney(contact.total_premium) : '',
    topProduct ? `主险：${topProduct}` : '',
  ].filter(Boolean);

  const callParts =
    customer.call_count > 0
      ? [
          `电话 ${customer.call_count} 次`,
          customer.last_call_at
            ? `上次 ${relTime(customer.last_call_at)}${customer.last_call_outcome ? ` ${OUTCOME_LABEL[customer.last_call_outcome] ?? customer.last_call_outcome}` : ''}`
            : '',
        ].filter(Boolean)
      : ['尚未致电'];

  if (mode === 'compact') {
    return (
      <section className="crm-precall-brief crm-precall-brief--compact" aria-label="拨前背景速览">
        <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
          <span className="tnum font-medium text-[color:var(--foreground)]">{policyParts.join(' · ')}</span>
          {isOrphan && <span className={badgeCls('info')}>孤儿单</span>}
          {contact.visit_priority === 'high' && <span className={badgeCls('warning')}>重点</span>}
          {streak >= 2 && <span className={badgeCls('warning')}>连未接 {streak} 次</span>}
          {customer.ever_rejected && <span className={badgeCls('error')}>曾拒绝</span>}
          <span className="tnum text-[color:var(--muted-foreground)]">{callParts.join(' · ')}</span>
        </div>
        {(latestNote || openTask) && (
          <div className="mt-1 space-y-0.5 text-[12px] text-[color:var(--muted-foreground)]">
            {latestNote && <p className="truncate">上次要点：{latestNote}</p>}
            {openTask && (
              <p className={`truncate ${taskOverdue ? 'text-[color:var(--error)]' : taskToday ? 'text-[color:var(--warning)]' : ''}`}>
                未结待办：{openTask.title}{openTask.due_at ? ` · ${plannedTime(openTask.due_at)}` : ''}
              </p>
            )}
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="crm-precall-brief" aria-label="拨前 3 秒速览">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium tracking-wide text-[color:var(--muted-foreground)]">
              拨前速览
            </span>
            {isOrphan && <span className={badgeCls('info')}>孤儿单</span>}
            {contact.visit_priority === 'high' && <span className={badgeCls('warning')}>重点</span>}
            {restriction && contact.tags.includes('仅微信') && <span className={badgeCls('info')}>仅微信</span>}
            {restriction && !contact.tags.includes('仅微信') && <span className={badgeCls('warning')}>{restriction}</span>}
            {customer.ever_rejected && <span className={badgeCls('error')}>曾拒绝</span>}
            {streak >= 2 && <span className={badgeCls('warning')}>连未接 {streak} 次 · 可转微信</span>}
            {recent7d && streak < 2 && <span className={badgeCls('neutral')}>近 7 天已拨</span>}
          </div>

          <p className="tnum truncate text-[12.5px] font-[440] text-[color:var(--foreground)]">
            {policyParts.join(' · ')}
          </p>

          <p className="tnum text-[12px] text-[color:var(--muted-foreground)]">
            {callParts.join(' · ')}
            {wechatCount > 0 && ` · 微信 ${wechatCount} 次${lastWechatAt ? `（${relTime(lastWechatAt)}）` : ''}`}
          </p>
        </div>

        {onWechatTouch && canWechat && (
          <button
            type="button"
            className={`${btn} h-7 shrink-0 px-2.5 text-[12px]`}
            onClick={() => onWechatTouch(streak >= 2 || customer.last_call_outcome === 'no_answer' ? 'missed_call' : undefined)}
          >
            <MessageCircle className="size-3.5" aria-hidden="true" />
            <span>微信轻触达</span>
          </button>
        )}
      </div>

      {(latestNote || openTask || latestCampaign) && (
        <dl className="crm-precall-anchors">
          {latestNote && (
            <div className="crm-precall-anchor">
              <dt>上次要点</dt>
              <dd className="truncate" title={latestNote}>{latestNote}</dd>
            </div>
          )}
          {openTask && (
            <div className="crm-precall-anchor">
              <dt>未结待办</dt>
              <dd
                className={`truncate ${taskOverdue ? 'text-[color:var(--error)] font-medium' : taskToday ? 'text-[color:var(--warning)] font-medium' : ''}`}
                title={`${openTask.title}${openTask.due_at ? ' · ' + plannedTime(openTask.due_at, true) : ''}`}
              >
                {openTask.title}
                {openTask.due_at ? ` · ${plannedTime(openTask.due_at)}` : ''}
              </dd>
            </div>
          )}
          {latestCampaign && latestMember && (
            <div className="crm-precall-anchor">
              <dt>最近活动</dt>
              <dd className="truncate" title={latestCampaign.name}>
                {latestCampaign.name} · {outcomeLabel(latestMember)}
              </dd>
            </div>
          )}
        </dl>
      )}
    </section>
  );
}
