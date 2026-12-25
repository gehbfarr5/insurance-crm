import { allowsWechat, phoneRestriction, type DeskCustomer, type WechatTouchScenario } from '@insurance-crm/shared';
import { ChevronDown, Star } from 'lucide-react';
import { useId, useState, type ReactNode, type Ref } from 'react';
import { plannedTime } from '../lib/task-workflow.js';
import { fmtMoney } from '../lib/format.js';
import { deskRows } from '../lib/desk-progress.js';
import { btnGhost } from '../lib/ui.js';
import { CallSummary, DialLink, FollowupStageCell, DeskRegistration, UnavailableRow, type QuickOutcome } from './DeskTable.js';

interface ListActions {
  onOpen: (c: DeskCustomer, pointer: boolean) => void;
  onQuick: (c: DeskCustomer, o?: QuickOutcome) => void;
  onDial: (c: DeskCustomer) => boolean;
  onWechatTouch?: (c: DeskCustomer, scenario?: WechatTouchScenario) => void;
}

function CustomerRow({ customer: c, current, status, onOpen, onQuick, onDial, onWechatTouch }: ListActions & {
  customer: DeskCustomer;
  current: boolean;
  status?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const details = useId();
  const bio = [c.gender !== '未知' ? c.gender : '', c.age != null ? c.age + '岁' : ''].filter(Boolean).join(' · ');
  const next = c.next_action_at && plannedTime(c.next_action_at);
  const streak = c.consecutive_no_answer ?? 0;
  const canWechat = Boolean(onWechatTouch && allowsWechat(phoneRestriction(c)));
  return (
    <article data-customer-id={c.id} data-current={current || undefined} className="v2-list-row"
      data-expanded={expanded}>
      <div className="v2-list-heading">
        <div className="flex min-w-0 items-center gap-1">
          <button type="button" className="desk-customer-name min-w-0 flex-1" aria-label={c.name} title={c.name}
            aria-describedby={details + '-status' + (next ? ' ' + details + '-plan' : '')}
            onClick={event => onOpen(c, event.detail > 0)}>
            <span className="flex items-center gap-1">
              <span className="truncate">{c.original_position ? c.original_position + ' · ' : ''}{c.name}</span>
              {c.visit_priority === 'high' && <Star size={13} className="shrink-0 text-[color:var(--warning)]" aria-label="重点跟进" />}
            </span>
            <small id={details + '-status'} className="block truncate">{status==='拟预约'?'有预约草稿':status || bio || c.address || '地址待补'}</small>
          </button>
          {streak >= 2 && (canWechat ? (
            <button type="button" className="crm-miss-streak shrink-0"
              title="连续未接，点击转微信补说明"
              onClick={e=>{e.stopPropagation();onWechatTouch?.(c,'missed_call')}}>
              连未接{streak}
            </button>
          ) : <span className="crm-miss-streak shrink-0">连未接{streak}</span>)}
        </div>
        <span className="v2-list-address truncate">{c.address || '地址待补'}</span>
        <DialLink customer={c} onDial={onDial} compact />
        <div className="v2-list-actions"><DeskRegistration customer={c} onQuick={onQuick} onWechatTouch={onWechatTouch} compact/></div>
        <button type="button" className={btnGhost + ' v2-list-toggle'} aria-expanded={expanded}
          aria-controls={details} aria-label={(expanded ? '收起' : '展开') + c.name + '的资料和登记操作'}
          onClick={() => setExpanded(value => !value)}>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
        {next && <small id={details + '-plan'} className="v2-list-plan">
          已有待办 · <span className="whitespace-nowrap">{next}</span>
        </small>}
      </div>
      <div hidden={!expanded} className="v2-list-details" id={details}>
        <p>{[bio, c.address || '地址待补', '总保费 ' + fmtMoney(c.total_premium), c.policy_total > 0 && c.policy_total + ' 张保单'].filter(Boolean).join(' · ')}</p>
        <FollowupStageCell c={c} />
        <CallSummary c={c} />
      </div>
    </article>
  );
}

export function DeskCardList({
  items, anchor, states, unavailable, onContinue, loading, message, scrollRef, onOpen, onQuick, onDial, onWechatTouch,
}: ListActions & {
  items: DeskCustomer[];
  anchor: string | null;
  states: Map<string, string>;
  unavailable: number[];
  onContinue: (position: number) => void;
  loading: boolean;
  message?: ReactNode;
  scrollRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div ref={scrollRef} role="region" aria-label="客户列表" tabIndex={0}
      className="v2-card-scroll min-h-0 flex-1 overflow-y-auto" aria-busy={loading}>
      {deskRows(items, unavailable).map(c => typeof c === 'number' ?
        <article key={'gap-' + c} data-unavailable-position={c} className="v2-list-row p-3">
          <UnavailableRow position={c} onContinue={onContinue} />
        </article> :
        <CustomerRow key={c.id} customer={c} current={anchor === c.id} status={states.get(c.id)}
          onOpen={onOpen} onQuick={onQuick} onDial={onDial} onWechatTouch={onWechatTouch} />
      )}
      {loading && !items.length && !unavailable.length && [0,1,2,3].map(i =>
        <div key={i} className="v2-list-row crm-desk-placeholder" aria-hidden="true">
          <div className="v2-list-heading"><div><i /><i /></div><i /><i /><i /></div>
        </div>
      )}
      {message}
    </div>
  );
}
