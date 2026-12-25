import { allowsWechat, phoneRestriction, type Customer, type DeskCustomer, type WechatTouchScenario, RAPPORT_TAGS } from '@insurance-crm/shared';
import { plannedTime } from '../lib/task-workflow.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { MessageCircle, Phone, Star } from 'lucide-react';
import { useState, useSyncExternalStore, type Ref } from 'react';
import {
  fmtDateTime,
  fmtMoney,
  OUTCOME_LABEL,
  OUTCOME_TONE,
  RAPPORT_LABEL,
  RAPPORT_TONE,
  relTime,
} from '../lib/format.js';
import { badgeCls, btn, selectCls } from '../lib/ui.js';
import { RollingNumber } from './Motion.js';
import { deskRows } from '../lib/desk-progress.js';

import { QuickActions, type QuickOutcome } from './QuickActions.js';
export { QuickActions, type QuickOutcome } from './QuickActions.js';

export function DeskRegistration({customer,restriction=phoneRestriction(customer),onQuick,onWechatTouch,compact=false}:{
  customer:DeskCustomer;
  restriction?:string|null;
  onQuick:(c:DeskCustomer,o?:QuickOutcome)=>void;
  onWechatTouch?:(c:DeskCustomer,scenario?:WechatTouchScenario)=>void;
  compact?:boolean;
}) {
  const isWechatOnly = customer.tags.some(tag => tag.trim() === '仅微信');
  const canWechat = Boolean(onWechatTouch && allowsWechat(restriction));
  if (!restriction) return <QuickActions onQuick={o=>onQuick(customer,o)}/>;
  return <div className="flex items-center gap-1">
    {isWechatOnly && canWechat && (
      <button type="button" className={btn+' h-7 shrink-0 px-2'}
        aria-label={'给'+customer.name+'发微信'}
        onClick={e=>{e.stopPropagation();onWechatTouch?.(customer)}}>
        <MessageCircle className="size-3.5" aria-hidden="true"/>
        <span>微信</span>
      </button>
    )}
    <button type="button" className={btn+' h-7 shrink-0 px-2'}
      title={restriction+'，请先说明通话来源'}
      aria-label={compact?'补记'+customer.name+'的通话，须说明来源':undefined}
      onClick={e=>{e.stopPropagation();onQuick(customer)}}>
      {compact?'补记':'说明来源并补记'}
    </button>
  </div>;
}

export function CallSummary({ c }: { c: DeskCustomer }) {
  return (
    <div className="crm-call-summary flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1">
      <span className="tnum whitespace-nowrap font-medium">
        <RollingNumber value={c.call_count} /> <span className="font-normal text-[color:var(--muted-foreground)]">次</span>
      </span>
      {c.last_call_at && c.last_call_outcome && (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <time
            dateTime={c.last_call_at}
            title={fmtDateTime(c.last_call_at)}
            className="tnum text-[13px] text-[color:var(--muted-foreground)]"
          >
            {relTime(c.last_call_at)}
          </time>
          <span className={badgeCls(OUTCOME_TONE[c.last_call_outcome] ?? 'neutral')}>
            {OUTCOME_LABEL[c.last_call_outcome] ?? c.last_call_outcome}
          </span>
        </span>
      )}
      {c.manual_summary && <span className="call-summary-line" title={c.manual_summary}>顾问备注 · {c.manual_summary}</span>}
      {c.last_call_summary && <span className="call-summary-line" title={c.last_call_summary}>{c.last_call_summary}</span>}
      {c.ever_rejected && c.last_call_outcome !== 'rejected' && (
        <span className={badgeCls('error')}>曾拒绝</span>
      )}
    </div>
  );
}

export function FollowupStageCell({ c }: { c: DeskCustomer }) {
  const day = beijingTime(c.next_action_at).slice(0, 10);
  const today = beijingTime(new Date().toISOString()).slice(0, 10);
  const urgency = day === today ? 'today' : day < today ? 'overdue' : 'upcoming';
  const dateText = c.next_action_at && plannedTime(c.next_action_at);
  const dateCls =
    urgency === 'overdue'
      ? 'text-[color:var(--error)] font-medium'
      : urgency === 'today'
        ? 'text-[color:var(--warning)] font-medium'
        : 'text-[color:var(--muted-foreground)]';

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className={badgeCls(RAPPORT_TONE[c.rapport_tag] ?? 'neutral')}>
        {RAPPORT_LABEL[c.rapport_tag] ?? c.rapport_tag}
      </span>
      {dateText && (
        <span className={`tnum whitespace-nowrap text-[13px] ${dateCls}`}>
          {urgency === 'overdue' ? `逾期 ${dateText}` : urgency === 'today' ? `今日 ${dateText}` : dateText}
        </span>
      )}
    </div>
  );
}

export function DialLink({
  customer,
  onDial,
  compact = false,
}: {
  customer: DeskCustomer;
  onDial: (c: DeskCustomer) => boolean;
  compact?: boolean;
}) {
  const reason=phoneRestriction(customer);
  if (reason || !customer.primary_phone) {
    const stopped = reason === '客户已要求暂停联系' || reason === '客户已停用';
    return <span className="text-[color:var(--muted-foreground)]" title={reason??undefined}>
      {!customer.primary_phone ? '电话待补' : reason?.includes('格式') ? '号码待核对' : stopped ? '已暂停全部联系' : customer.tags.includes('仅微信') ? '仅微信' : '已暂停电话'}
    </span>;
  }
  const verify = customer.phone_review === 'changed' ? '号码已变' : customer.phone_review ? '旧名单未记号码' : '';
  return (
    <button type="button" data-direct-dial={verify ? undefined : customer.id}
      onClick={(e) => {
        e.stopPropagation();
        if (e.detail > 1) return;
        if (verify && !window.confirm(verify+'。请核对「'+customer.name+'」的现用号码 '+customer.primary_phone+'，确认无误后拨号。')) return;
        onDial(customer);
      }}
      title={verify ? verify+'，请核对后拨号' : '点击直接拨号'}
      className={
        compact
          ? 'tnum inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 py-0.5 font-medium text-[color:var(--foreground)] transition-colors duration-120 hover:bg-[var(--primary-soft-bg)] hover:text-[color:var(--primary-soft-fg)]'
          : 'tnum inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-md border border-[var(--btn-border)] bg-[var(--btn-bg)] px-3 text-[13px] font-medium text-[color:var(--btn-fg)] transition-colors duration-120 hover:bg-[var(--btn-hover)]'
      }
    >
      <Phone className="size-3.5 shrink-0 text-[color:var(--muted-foreground)]" aria-hidden="true" />
      <span>{verify ? (customer.phone_review==='changed'?'改号核对':'核对号码') : customer.primary_phone}</span>
    </button>
  );
}

export function UnavailableRow({position,onContinue}:{position:number;onContinue:(position:number)=>void}) {
  return <div className="flex items-center gap-3 text-[color:var(--muted-foreground)]">
    <span>第 {position} 位 · 已归档或不在档</span>
    <button type="button" className="crm-link desk-customer-name" onClick={()=>onContinue(position)}>跳到下一位</button>
  </div>;
}

const mobileWidth = '(max-width: 767px)';
function subscribeWidth(change: () => void) {
  const query = window.matchMedia(mobileWidth);
  query.addEventListener('change', change);
  return () => query.removeEventListener('change', change);
}

export function useMobileDesk() {
  return useSyncExternalStore(subscribeWidth, () => window.matchMedia(mobileWidth).matches, () => false);
}

export function DeskTable({
  items, anchor, states, hidden, unavailable, onContinue,
  loading, message,
  scrollRef,
  onOpen,
  onQuick,
  onDial,
  onWechatTouch,
  onChangeStage,
}: {
  items: DeskCustomer[]; anchor:string|null; states:Map<string,string>;hidden:string[];
  unavailable:number[];onContinue:(position:number)=>void;
  loading: boolean;
  message?: React.ReactNode;
  scrollRef: Ref<HTMLDivElement>;
  onOpen: (c: DeskCustomer, pointer: boolean) => void;
  onQuick: (c: DeskCustomer, o?: QuickOutcome) => void;
  onDial: (c: DeskCustomer) => boolean;
  onWechatTouch?: (c: DeskCustomer, scenario?: WechatTouchScenario) => void;
  onChangeStage: (c: DeskCustomer, tag: Customer['rapport_tag']) => void;
}) {
  const mobile = useMobileDesk();
  const [widths,setWidths]=useState<Record<string,number>>(()=>{
    try{return JSON.parse(localStorage.getItem('crm.v2.widths')||'{}')??{}}catch{return {}}
  });
  function resize(column:string,width:number){
    setWidths(old=>{
      const next={...old,[column]:Math.max(88,Math.min(Math.round(width),540))};
      try{localStorage.setItem('crm.v2.widths',JSON.stringify(next))}catch{/* current view still resizes */}
      return next;
    });
  }
  const fields:[string,number,(c:DeskCustomer)=>React.ReactNode][]=[
    ['客户',mobile ? 180 : 266,c=><div className="flex items-center gap-1.5">
      {c.original_position&&<small className="text-[color:var(--muted-foreground)]">{c.original_position}</small>}
      <button type="button" className="desk-customer-name truncate text-left hover:underline" onClick={e=>{e.stopPropagation();onOpen(c,e.detail>0)}}>{c.name}</button>
      {c.visit_priority==='high'&&<Star size={14} className="shrink-0 text-[color:var(--warning)]" aria-label="重点"/>}
      <small className="v2-table-bio">{[c.gender!=='未知'?c.gender:'',c.age!=null?c.age+(c.birthday?'周岁':'岁（估）'):''].filter(Boolean).join(' ')}</small>
      {states.get(c.id)&&<small className="v2-progress">{states.get(c.id)}</small>}
    </div>],
    ['拨号',155,c=><DialLink customer={c} onDial={onDial} compact/>],
    ['居住地区',150,c=><span title={c.address??''}>{c.address||'地址待补'}</span>],
    ['上次结果与备注',215,c=><span className="inline-flex max-w-full items-center gap-1.5" title={c.last_call_summary||c.manual_summary||''}>
      {(c.consecutive_no_answer ?? 0) >= 2 && (onWechatTouch && allowsWechat(phoneRestriction(c)) ? (
        <button type="button" className="crm-miss-streak" title="连续未接，点击转微信补说明"
          onClick={e=>{e.stopPropagation();onWechatTouch(c,'missed_call')}}>
          连未接 {c.consecutive_no_answer}
        </button>
      ) : (
        <span className="crm-miss-streak">连未接 {c.consecutive_no_answer}</span>
      ))}
      <span className="truncate">{c.last_call_outcome?(OUTCOME_LABEL[c.last_call_outcome]??c.last_call_outcome)+' · ':''}{c.last_call_summary||c.manual_summary||'—'}</span>
    </span>],
    ['下次行动',158,c=>c.next_action_at?<span className="tnum" title={plannedTime(c.next_action_at,true)}>{plannedTime(c.next_action_at)}</span>:'—'],
    ['有效联络',116,c=>c.last_contact_at?relTime(c.last_contact_at):'暂无'],
    ['快捷登记',232,c=><DeskRegistration customer={c} onQuick={onQuick} onWechatTouch={onWechatTouch}/>],
    ['沟通感受',122,c=><select className={selectCls+' h-7'} value={c.rapport_tag} aria-label={'修改'+c.name+'沟通感受'}
      onClick={e=>e.stopPropagation()} onChange={e=>onChangeStage(c,e.target.value as Customer['rapport_tag'])}>
      {RAPPORT_TAGS.map(t=><option key={t} value={t}>{RAPPORT_LABEL[t]}</option>)}
    </select>],
    ['总保费',116,c=>c.total_premium==null?'待核实':fmtMoney(c.total_premium)],
  ];
  const shown=fields.filter(([label])=>!hidden.includes(label));
  return <div ref={scrollRef} tabIndex={0} role="region" aria-label="客户列表" className="desk-scroll min-h-0 flex-1" aria-busy={loading}>
    <table className="desk-table v2-desk-table" style={{minWidth:shown.reduce((w,[label,defaultWidth])=>w+(widths[label]??defaultWidth),0)}}>
      <caption className="sr-only">客户筛选与跟进列表</caption>
      <colgroup>{shown.map(([label,size])=><col key={label} style={{width:widths[label]??size}}/>)}</colgroup>
      <thead><tr>{shown.map(([label,size])=><th key={label} scope="col">{label}
        <span className="v2-col-grip" tabIndex={0} role="separator" aria-orientation="vertical" aria-label={'调整'+label+'列宽'}
          aria-valuemin={88} aria-valuemax={540} aria-valuenow={widths[label]??size}
          onKeyDown={e=>{if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();resize(label,(widths[label]??size)+(e.key==='ArrowLeft'?-12:12))}}}
          onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);e.currentTarget.dataset.start=String(e.clientX-(widths[label]??size))}}
          onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))resize(label,e.clientX-Number(e.currentTarget.dataset.start))}}/>
      </th>)}</tr></thead>
      <tbody aria-busy={loading}>
        {loading && !items.length && !unavailable.length && [0,1,2,3].map(i=>
          <tr key={i} className="crm-desk-placeholder" aria-hidden="true">
            {shown.map(([label])=><td key={label}><i /></td>)}
          </tr>
        )}
        {deskRows(items,unavailable).map(c=>typeof c==='number'
          ? <tr key={'gap-'+c} data-unavailable-position={c}><td colSpan={shown.length}>
              <UnavailableRow position={c} onContinue={onContinue}/>
            </td></tr>
          : <tr key={c.id} className="cursor-pointer" data-customer-id={c.id} data-current={anchor===c.id||undefined} onClick={e=>onOpen(c,e.detail>0)}>
          {shown.map(([label,,render])=><td key={label}>{render(c)}</td>)}
        </tr>)}
      </tbody>
    </table>
    {message}
  </div>
}
