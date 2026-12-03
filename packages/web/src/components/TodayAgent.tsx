import { useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { ArrowUp, ArrowUpRight, CalendarDays, ChevronRight, Sparkles, UsersRound, X } from 'lucide-react';
import {
  TODAY_QUERY_EXAMPLES, type CalendarEntry, type TodayQueryResult, type TodayScreeningFilters,
} from '@insurance-crm/shared';
import { clock, dayKey, dayLabel, eventDay, eventKey, eventTime } from '../lib/today-date.js';
import type { TodayQuery } from '../lib/useTodayQuery.js';

const monthDay = (day: string) => dayLabel(day, { month: 'long', day: 'numeric' });
const readTime = (time: string) => monthDay(dayKey(time)) + ' ' + clock(time) + ' 读回';
const calls = {
  never_called: '从未外呼', exclude_7d: '排除近 7 天已外呼',
  exclude_rejected: '排除曾拒绝', invited: '曾应邀',
};

function screeningLabels(f: TodayScreeningFilters) {
  const age = f.min_age !== undefined && f.max_age !== undefined ? f.min_age + '–' + f.max_age + ' 岁'
    : f.min_age !== undefined ? '至少 ' + f.min_age + ' 岁' : f.max_age !== undefined ? '至多 ' + f.max_age + ' 岁' : '';
  const premium = f.min_premium !== undefined && f.max_premium !== undefined ? f.min_premium + '–' + f.max_premium + ' 元保费'
    : f.min_premium !== undefined ? '保费至少 ' + f.min_premium + ' 元' : f.max_premium !== undefined ? '保费至多 ' + f.max_premium + ' 元' : '';
  return [f.address_query && '住宅地址含「' + f.address_query + '」', f.gender, age, premium, f.call_filter && calls[f.call_filter]].filter(Boolean);
}

type Props = {
  query: TodayQuery;
  disabled: boolean;
  onEvent: (event: CalendarEntry, trigger: MouseEvent<HTMLButtonElement>) => void;
  onCustomer: (id: string) => void;
  onScreening: (filters: TodayScreeningFilters, selectionKey?: string) => void;
  onCalendar: (date: string) => void;
};

function QueryContent({ result, onRetry, ...actions }: Pick<Props, 'onCalendar' | 'onCustomer' | 'onEvent' | 'onScreening' | 'disabled'> & {
  result: TodayQueryResult;
  onRetry: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (result.kind === 'clarify') return <p className="today-query-message">{result.question}</p>;
  if (result.kind === 'calendar') {
    const { calendar } = result;
    const items = expanded ? calendar.items : calendar.items.slice(0, 5);
    return <>
      <p className="today-meta">{monthDay(result.from)} 至 {monthDay(result.through)} · 北京时间 · iCloud 工作日历
        {calendar.status === 'ready' && ' · ' + calendar.items.length + ' 项'}</p>
      {calendar.last_success_at && <p className="today-meta">{readTime(calendar.last_success_at)}</p>}
      {calendar.status !== 'ready' ? <p className="today-query-message" role="alert">{calendar.message ?? '工作日历暂未读到。'}</p>
        : items.length === 0 ? <p className="today-query-message">这段时间没有已约日程。</p>
          : <ul className="today-rows">{items.map(event => <li key={eventKey(event)}>
            <button className="today-result-row" onClick={trigger => actions.onEvent(event, trigger)}>
              <span><strong>{event.title}</strong><small>{monthDay(eventDay(event))} · {eventTime(event)}
                {event.status === 'cancelled' && ' · 已取消'}</small></span>
              <ChevronRight size={16} absoluteStrokeWidth aria-hidden="true" />
            </button>
          </li>)}</ul>}
      <div className="today-query-actions">
        {calendar.status !== 'ready' && <button className="today-button" disabled={actions.disabled} onClick={onRetry}>重试查询</button>}
        {calendar.items.length > 5 && <button className="today-button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? '收起多余日程' : '查看其余 ' + (calendar.items.length - 5) + ' 项'}
        </button>}
        <button className="today-button" onClick={() => actions.onCalendar(result.from)}>打开工作日历</button>
      </div>
    </>;
  }
  return <>
    <p className="today-meta">{screeningLabels(result.filters).join(' · ')} · {result.total} 位</p>
    <p className="today-meta">CRM 客户档案 · {readTime(result.read_at)}</p>
    {result.items.length === 0 ? <p className="today-query-message">没有符合当前条件的客户。</p>
      : <ul className="today-rows">{result.items.map(customer => <li key={customer.id}>
        <button className="today-result-row" disabled={actions.disabled} onClick={() => actions.onCustomer(customer.id)}>
          <span><strong>{customer.name}</strong>
            <small>{[customer.gender, customer.age != null && customer.age + ' 岁',
              customer.last_call_at ? '上次外呼 ' + monthDay(dayKey(customer.last_call_at)) : '暂无外呼记录'].filter(Boolean).join(' · ')}</small>
          </span>
          <ChevronRight size={16} absoluteStrokeWidth aria-hidden="true" />
        </button>
      </li>)}</ul>}
    <div className="today-query-actions">
      <button className="today-button" disabled={actions.disabled} onClick={() => actions.onScreening(result.filters, result.selection_key)}>
        在客户中查看{result.total > result.items.length ? '全部 ' + result.total + ' 位' : '筛选结果'}
      </button>
    </div>
  </>;
}

export function TodayAgent({ query, disabled, ...actions }: Props) {
  const heading = useId();
  const prompt = useId();
  const resultTitle = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const { state, text, setText, run, dismiss } = query;
  const result = state.status === 'success' ? state.result : undefined;
  const title = state.status === 'loading' ? '正在查询' : state.status === 'error' ? '查询暂未完成'
    : result?.kind === 'calendar' ? '日程查询结果' : result?.kind === 'screening' ? '客户筛选结果' : '需要补充条件';
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = '';
    if (el.scrollHeight > el.clientHeight) el.style.height = el.scrollHeight + 'px';
  }, [text]);

  return <section className="today-agent" aria-labelledby={heading}>
    <h1 id={heading}>今天做什么？</h1>
    <form className="today-composer" onSubmit={event => {
      event.preventDefault();
      if (!disabled && text.trim()) void run({ text });
    }}>
      <label htmlFor={prompt} className="sr-only">询问 CRM，查询日程或筛选客户</label>
      <textarea id={prompt} ref={field} rows={2} maxLength={600} spellCheck={false}
        placeholder="查日程，或按条件筛客户…" value={text} onChange={event => setText(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} />
      <div className="today-composer-bar">
        <span><Sparkles size={16} absoluteStrokeWidth aria-hidden="true" />询问 CRM</span>
        <button type="submit" className="today-button today-primary" disabled={disabled || !text.trim()}>
          发送<ArrowUp size={17} absoluteStrokeWidth aria-hidden="true" />
        </button>
      </div>
    </form>
    <div className="today-query-examples" aria-label="示例查询">
      {TODAY_QUERY_EXAMPLES.map((example, index) => {
        const Icon = index === 0 ? CalendarDays : UsersRound;
        return <button className="today-button" key={example.id} disabled={disabled} onClick={() => void run({ preset: example.id })}>
          <Icon size={16} absoluteStrokeWidth aria-hidden="true" />{example.label}
          <ArrowUpRight size={13} absoluteStrokeWidth aria-hidden="true" />
        </button>;
      })}
    </div>
    {disabled && <p className="today-meta today-query-offline">联网后可查询最新日程和客户。</p>}
    <p className="sr-only" role="status">{state.status === 'idle' ? '' : title}</p>
    {state.status !== 'idle' && <section className="today-query-result" aria-labelledby={resultTitle} aria-busy={state.status === 'loading'}>
      <header>
        <h2 id={resultTitle}>{title}</h2>
        <button className="today-icon-button" aria-label="收起查询结果" onClick={() => {
          dismiss();
          field.current?.focus({ preventScroll: true });
        }}><X size={18} absoluteStrokeWidth aria-hidden="true" /></button>
      </header>
      {state.status === 'loading' && <p className="today-query-message">正在读取符合条件的记录…</p>}
      {state.status === 'error' && <div className="today-query-error">
        <p className="today-query-message" role="alert">{state.message}</p>
        <button className="today-button" disabled={disabled} onClick={() => void run(state.request)}>重试查询</button>
      </div>}
      {state.status === 'success' && <QueryContent result={state.result} onRetry={() => void run(state.request)}
        disabled={disabled} {...actions} />}
    </section>}
  </section>;
}
