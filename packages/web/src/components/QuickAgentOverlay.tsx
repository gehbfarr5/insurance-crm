import { useEffect, useRef } from 'react';
import {
  ArrowUp,
  Asterisk,
  CalendarDays,
  CalendarRange,
  ChevronRight,
  ListChecks,
  NotebookPen,
  Phone,
  RotateCcw,
  Settings,
  UsersRound,
  X,
} from 'lucide-react';
import type { CalendarEntry, TodayQueryResult, TodayScreeningFilters } from '@insurance-crm/shared';
import { dayKey, dayLabel, eventDay, eventKey, eventTime } from '../lib/today-date.js';
import type { TodayQuery } from '../lib/useTodayQuery.js';

const monthDay = (day: string) => dayLabel(day, { month: 'long', day: 'numeric' });
const calls = {
  never_called: '从未外呼',
  exclude_7d: '排除近 7 天已外呼',
  exclude_rejected: '排除曾拒绝',
  invited: '曾应邀',
};

function screeningChips(f: TodayScreeningFilters): string[] {
  const age = f.min_age !== undefined && f.max_age !== undefined ? `${f.min_age}–${f.max_age} 岁`
    : f.min_age !== undefined ? `至少 ${f.min_age} 岁` : f.max_age !== undefined ? `至多 ${f.max_age} 岁` : '';
  const prem = f.min_premium !== undefined && f.max_premium !== undefined ? `${f.min_premium}–${f.max_premium} 元`
    : f.min_premium !== undefined ? `保费至少 ${f.min_premium} 元` : f.max_premium !== undefined ? `保费至多 ${f.max_premium} 元` : '';
  return [
    f.address_query && `地址：${f.address_query}`,
    f.gender && `性别：${f.gender}`,
    age,
    prem,
    f.call_filter && calls[f.call_filter],
  ].filter((x): x is string => Boolean(x));
}

function PanelStage({
  result,
  disabled,
  onRetry,
  onEvent,
  onCustomer,
  onScreening,
  onCalendar,
  onClose,
}: {
  result: TodayQueryResult;
  disabled: boolean;
  onRetry: () => void;
  onEvent: (event: CalendarEntry) => void;
  onCustomer: (id: string) => void;
  onScreening: (filters: TodayScreeningFilters, selectionKey?: string) => void;
  onCalendar: (date: string) => void;
  onClose: () => void;
}) {
  if (result.kind === 'clarify') {
    return (
      <div className="ac-flash-row rounded-[8px] border border-[var(--card-border)] px-3.5 py-3 text-[13px] text-[color:var(--foreground)]" style={{ borderWidth: '0.5px' }}>
        {result.question}
      </div>
    );
  }

  if (result.kind === 'calendar') {
    const { calendar } = result;
    const items = calendar.items.slice(0, 6);
    return (
      <div className="space-y-2.5">
        <div className="ac-flash-row flex flex-wrap items-center justify-between gap-2 rounded-md px-1 py-0.5">
          <div className="tnum text-[12px] text-[color:var(--muted-foreground)]">
            {monthDay(result.from)} 至 {monthDay(result.through)} · iCloud 工作日历
          </div>
          {calendar.status === 'ready' && (
            <span className="tnum text-[12px] text-[color:var(--muted-foreground)]">共 {calendar.items.length} 项</span>
          )}
        </div>

        {calendar.status !== 'ready' ? (
          <div className="flex items-center justify-between gap-2 rounded-[8px] border border-[var(--error-border)] bg-[var(--error-bg)] px-3 py-2.5 text-[13px] text-[color:var(--error)]" style={{ borderWidth: '0.5px' }}>
            <span>{calendar.message ?? '工作日历暂未读到。'}</span>
            <button type="button" className="crm-control h-7" disabled={disabled} onClick={onRetry}>重试</button>
          </div>
        ) : items.length === 0 ? (
          <p className="rounded-[8px] border border-[var(--card-border)] px-4 py-6 text-center text-[13px] text-[color:var(--muted-foreground)]" style={{ borderWidth: '0.5px' }}>
            这段时间没有已约日程。
          </p>
        ) : (
          <ul className="divide-y divide-[var(--card-border)] overflow-hidden rounded-[8px] border border-[var(--card-border)]" style={{ borderWidth: '0.5px' }}>
            {items.map((ev) => (
              <li key={eventKey(ev)}>
                <button
                  type="button"
                  onClick={() => {
                    onEvent(ev);
                    onClose();
                  }}
                  className="flex min-h-[40px] w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2 text-left text-[13px] transition-colors hover:bg-[var(--hover)]"
                >
                  <div className="min-w-0">
                    <div className="truncate font-[440]">{ev.title}</div>
                    <div className="tnum text-[12px] text-[color:var(--muted-foreground)]">
                      {monthDay(eventDay(ev))} · {eventTime(ev)}
                    </div>
                  </div>
                  <ChevronRight size={14} className="shrink-0 text-[color:var(--muted-foreground)]" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex justify-end">
          <button
            type="button"
            className="crm-control h-7 text-[12px]"
            onClick={() => {
              onCalendar(result.from);
              onClose();
            }}
          >
            打开工作日历 <ChevronRight size={13} />
          </button>
        </div>
      </div>
    );
  }

  const chips = screeningChips(result.filters);
  return (
    <div className="space-y-2.5">
      <div className="ac-flash-row flex flex-wrap items-center gap-1.5 rounded-md px-1 py-0.5">
        <span className="text-[12px] text-[color:var(--muted-foreground)]">当前条件：</span>
        {chips.length > 0 ? chips.map((c) => (
          <span
            key={c}
            className="inline-flex h-6 items-center rounded-[4px] border border-[var(--card-border)] bg-[var(--surface-subtle)] px-2 text-[12px] text-[color:var(--foreground)]"
            style={{ borderWidth: '0.5px' }}
          >
            {c}
          </span>
        )) : (
          <span className="text-[12px] text-[color:var(--muted-foreground)]">全部客户</span>
        )}
        <span className="tnum ml-auto text-[12px] text-[color:var(--muted-foreground)]">共 {result.total} 位</span>
      </div>

      {result.items.length === 0 ? (
        <p className="rounded-[8px] border border-[var(--card-border)] px-4 py-6 text-center text-[13px] text-[color:var(--muted-foreground)]" style={{ borderWidth: '0.5px' }}>
          没有符合当前条件的客户，可在下方继续调整条件。
        </p>
      ) : (
        <ul className="divide-y divide-[var(--card-border)] overflow-hidden rounded-[8px] border border-[var(--card-border)]" style={{ borderWidth: '0.5px' }}>
          {result.items.slice(0, 6).map((c) => (
            <li key={c.id}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  onCustomer(c.id);
                  onClose();
                }}
                className="flex min-h-[40px] w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2 text-left text-[13px] transition-colors hover:bg-[var(--hover)]"
              >
                <div className="min-w-0">
                  <div className="truncate font-[440]">{c.name}</div>
                  <div className="tnum text-[12px] text-[color:var(--muted-foreground)]">
                    {[c.gender, c.age != null && `${c.age} 岁`, c.last_call_at ? `上次外呼 ${monthDay(dayKey(c.last_call_at))}` : '暂无外呼记录']
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>
                <ChevronRight size={14} className="shrink-0 text-[color:var(--muted-foreground)]" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex justify-end">
        <button
          type="button"
          className="crm-control h-7 text-[12px]"
          disabled={disabled}
          onClick={() => {
            onScreening(result.filters, result.selection_key);
            onClose();
          }}
        >
          在客户页查看{result.total > result.items.length ? `全部 ${result.total} 位` : '筛选结果'}
          <ChevronRight size={13} />
        </button>
      </div>
    </div>
  );
}

export function QuickAgentOverlay({
  open,
  query,
  disabled,
  onClose,
  onEvent,
  onCustomer,
  onScreening,
  onCalendar,
  onNavigate,
  onQuickCall,
  onOpenIntake,
}: {
  open: boolean;
  query: TodayQuery;
  disabled: boolean;
  onClose: () => void;
  onEvent: (event: CalendarEntry) => void;
  onCustomer: (id: string) => void;
  onScreening: (filters: TodayScreeningFilters, selectionKey?: string) => void;
  onCalendar: (date?: string) => void;
  onNavigate: (target: 'today' | 'desk' | 'calendar' | 'tasks' | 'sync') => void;
  onQuickCall: () => void;
  onOpenIntake: (initialText?: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const { state, text, setText, run, dismiss } = query;

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!disabled && text.trim()) void run({ text });
  };

  const hasResult = state.status !== 'idle';

  /* 形态 A：Accordee 640px 居中大浮层（结构化结果原地刷新 + 底部持续输入栏） */
  return (
    <>
      <div className="ac-cmd-backdrop" onClick={onClose} />
      <div className="ac-cmd-dialog" role="dialog" aria-modal="true" aria-label="AI 助手面板">
        {/* Panel Header */}
        <header className="ac-cmd-topbar">
          <div className="flex items-center gap-2 text-[13px] font-[440]">
            <Asterisk size={14} strokeWidth={2} className="text-[color:var(--link)]" aria-hidden="true" />
            <span>
              {state.status === 'loading'
                ? '正在解析需求…'
                : state.status === 'success'
                  ? state.result.kind === 'calendar'
                    ? '日程查询结果'
                    : state.result.kind === 'screening'
                      ? '筛查结果 · 可继续调整'
                      : '需要补充说明'
                  : 'AI 助手'}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={disabled}
              className="crm-control h-7 px-2.5 text-[12px]"
              onClick={() => {
                const draftText = text.trim() || undefined;
                onClose();
                onOpenIntake(draftText);
              }}
            >
              <NotebookPen size={13} strokeWidth={2} aria-hidden="true" />
              写入预览（记一笔）
            </button>
            {hasResult && (
              <button
                type="button"
                className="crm-control crm-control--ghost h-7 px-2 text-[12px]"
                onClick={() => {
                  dismiss();
                  setText('');
                  inputRef.current?.focus({ preventScroll: true });
                }}
              >
                <RotateCcw size={13} aria-hidden="true" />
                清空
              </button>
            )}
            <button
              type="button"
              aria-label="关闭面板"
              className="ac-bar-icon-btn"
              onClick={onClose}
            >
              <X size={15} strokeWidth={2} />
            </button>
          </div>
        </header>

        {/* Upper Stage: Live Structured Result (Updates IN-PLACE) */}
        <div className="ac-cmd-body">
          {state.status === 'loading' && (
            <div className="space-y-2 p-4" role="status">
              <div className="h-9 rounded-md bg-[var(--surface-subtle)]" />
              <div className="h-9 w-4/5 rounded-md bg-[var(--surface-subtle)]" />
            </div>
          )}

          {state.status === 'error' && (
            <div className="p-4">
              <div className="flex items-center justify-between gap-2 rounded-[8px] border border-[var(--error-border)] bg-[var(--error-bg)] px-3.5 py-2.5" style={{ borderWidth: '0.5px' }}>
                <p className="text-[13px] text-[color:var(--error)]" role="alert">{state.message}</p>
                <button type="button" className="crm-control h-7" disabled={disabled} onClick={() => void run(state.request)}>
                  重试
                </button>
              </div>
            </div>
          )}

          {state.status === 'success' && (
            <div className="p-4">
              <PanelStage
                result={state.result}
                disabled={disabled}
                onRetry={() => void run(state.request)}
                onEvent={onEvent}
                onCustomer={onCustomer}
                onScreening={onScreening}
                onCalendar={(d) => onCalendar(d)}
                onClose={onClose}
              />
            </div>
          )}

          {state.status === 'idle' && (
            <div className="p-3">
              <div className="px-2 pb-1.5 text-[11px] text-[color:var(--muted-foreground)]">快捷跳转与常用操作</div>
              <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
                {([
                  ['today', 'Today 首页', CalendarDays],
                  ['desk', '客户工作台', UsersRound],
                  ['calendar', '工作日历', CalendarRange],
                  ['tasks', '全部待办', ListChecks],
                  ['sync', '设置', Settings],
                ] as const).map(([id, label, Icon]) => (
                  <button
                    key={id}
                    type="button"
                    disabled={disabled && id !== 'today' && id !== 'sync'}
                    onClick={() => {
                      onNavigate(id);
                      onClose();
                    }}
                    className="flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[13px] text-[color:var(--link)] transition-colors hover:bg-[var(--hover)] hover:text-[color:var(--foreground)] disabled:opacity-40"
                  >
                    <Icon size={15} strokeWidth={2} className="text-[color:var(--muted-foreground)]" />
                    <span className="truncate">{label}</span>
                  </button>
                ))}
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    onClose();
                    onQuickCall();
                  }}
                  className="flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[13px] text-[color:var(--link)] transition-colors hover:bg-[var(--hover)] hover:text-[color:var(--foreground)] disabled:opacity-40"
                >
                  <Phone size={15} strokeWidth={2} className="text-[color:var(--muted-foreground)]" />
                  <span className="truncate">记通话</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Lower Bar: Continuous Natural-Language Input / Refinement Bar */}
        <form className="ac-cmd-footer" onSubmit={submit}>
          {hasResult && (
            <div className="mb-1.5 text-[11px] text-[color:var(--muted-foreground)]">
              结果不够准确？可直接改写或补充条件后按 Enter 原地刷新
            </div>
          )}
          <div className="flex items-center gap-2">
            <input
              ref={inputRef}
              type="text"
              value={text}
              disabled={disabled}
              onChange={(e) => setText(e.target.value)}
              placeholder={
                disabled
                  ? '联网后可查询日程和筛选客户'
                  : hasResult
                    ? '输入调整后的日程或筛客条件，按 Enter 更新…'
                    : '查日程（如「下周安排」）或筛客（如「白云区女性未外呼」）…'
              }
              className="crm-field h-8 flex-1 text-[13px]"
            />
            <button
              type="submit"
              disabled={disabled || !text.trim() || state.status === 'loading'}
              className="crm-control crm-control--primary h-8 px-3 text-[12px]"
            >
              <ArrowUp size={14} strokeWidth={2} aria-hidden="true" />
              {hasResult ? '更新结果' : '查询'}
            </button>
          </div>
        </form>
      </div>
    </>
  );
}
