import { useEffect, useRef } from 'react';
import {
  ArrowUp,
  CalendarDays,
  CalendarRange,
  ChevronRight,
  ListChecks,
  Phone,
  Settings,
  Sparkles,
  UsersRound,
  X,
} from 'lucide-react';
import type { CalendarEntry, TodayQueryResult, TodayScreeningFilters } from '@insurance-crm/shared';
import { dayKey, dayLabel, eventDay, eventKey, eventTime } from '../lib/today-date.js';
import type { TodayQuery } from '../lib/useTodayQuery.js';

export type AiOverlayMode = 'float' | 'command' | null;

const monthDay = (day: string) => dayLabel(day, { month: 'long', day: 'numeric' });
const calls = {
  never_called: '从未外呼',
  exclude_7d: '排除近 7 天已外呼',
  exclude_rejected: '排除曾拒绝',
  invited: '曾应邀',
};

function screeningSummary(f: TodayScreeningFilters) {
  const age = f.min_age !== undefined && f.max_age !== undefined ? `${f.min_age}–${f.max_age} 岁`
    : f.min_age !== undefined ? `至少 ${f.min_age} 岁` : f.max_age !== undefined ? `至多 ${f.max_age} 岁` : '';
  const prem = f.min_premium !== undefined && f.max_premium !== undefined ? `${f.min_premium}–${f.max_premium} 元`
    : f.min_premium !== undefined ? `保费至少 ${f.min_premium} 元` : f.max_premium !== undefined ? `保费至多 ${f.max_premium} 元` : '';
  return [f.address_query && `地址含「${f.address_query}」`, f.gender, age, prem, f.call_filter && calls[f.call_filter]]
    .filter(Boolean)
    .join(' · ');
}

function OverlayResults({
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
    return <p className="px-2 py-2 text-[13px] text-[color:var(--muted-foreground)]">{result.question}</p>;
  }
  if (result.kind === 'calendar') {
    const { calendar } = result;
    const items = calendar.items.slice(0, 6);
    return (
      <div className="space-y-2">
        <div className="tnum px-2 text-[11px] text-[color:var(--muted-foreground)]">
          {monthDay(result.from)} 至 {monthDay(result.through)} · iCloud 工作日历
          {calendar.status === 'ready' && ` · ${calendar.items.length} 项`}
        </div>
        {calendar.status !== 'ready' ? (
          <div className="flex items-center justify-between gap-2 px-2 text-[13px] text-[color:var(--error)]">
            <span>{calendar.message ?? '工作日历暂未读到。'}</span>
            <button type="button" className="crm-control" disabled={disabled} onClick={onRetry}>重试</button>
          </div>
        ) : items.length === 0 ? (
          <p className="px-2 py-2 text-[13px] text-[color:var(--muted-foreground)]">这段时间没有已约日程。</p>
        ) : (
          <ul className="divide-y divide-[var(--card-border)] rounded-[8px] border border-[var(--card-border)]" style={{ borderWidth: '0.5px' }}>
            {items.map((ev) => (
              <li key={eventKey(ev)}>
                <button
                  type="button"
                  onClick={() => {
                    onEvent(ev);
                    onClose();
                  }}
                  className="flex min-h-[38px] w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-[13px] transition-colors hover:bg-[var(--hover)]"
                >
                  <div className="min-w-0">
                    <div className="truncate font-[440]">{ev.title}</div>
                    <div className="tnum text-[11px] text-[color:var(--muted-foreground)]">
                      {monthDay(eventDay(ev))} · {eventTime(ev)}
                    </div>
                  </div>
                  <ChevronRight size={14} className="shrink-0 text-[color:var(--muted-foreground)]" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex justify-end px-1">
          <button
            type="button"
            className="crm-control crm-control--ghost h-7 text-[12px]"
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

  return (
    <div className="space-y-2">
      <div className="tnum px-2 text-[11px] text-[color:var(--muted-foreground)]">
        {screeningSummary(result.filters) || '客户筛选'} · 共 {result.total} 位
      </div>
      {result.items.length === 0 ? (
        <p className="px-2 py-2 text-[13px] text-[color:var(--muted-foreground)]">没有符合当前条件的客户。</p>
      ) : (
        <ul className="divide-y divide-[var(--card-border)] rounded-[8px] border border-[var(--card-border)]" style={{ borderWidth: '0.5px' }}>
          {result.items.slice(0, 6).map((c) => (
            <li key={c.id}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  onCustomer(c.id);
                  onClose();
                }}
                className="flex min-h-[38px] w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-[13px] transition-colors hover:bg-[var(--hover)]"
              >
                <div className="min-w-0">
                  <div className="truncate font-[440]">{c.name}</div>
                  <div className="tnum text-[11px] text-[color:var(--muted-foreground)]">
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
      <div className="flex justify-end px-1">
        <button
          type="button"
          className="crm-control crm-control--ghost h-7 text-[12px]"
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
  mode,
  query,
  disabled,
  onClose,
  onEvent,
  onCustomer,
  onScreening,
  onCalendar,
  onNavigate,
  onQuickCall,
}: {
  mode: AiOverlayMode;
  query: TodayQuery;
  disabled: boolean;
  onClose: () => void;
  onEvent: (event: CalendarEntry) => void;
  onCustomer: (id: string) => void;
  onScreening: (filters: TodayScreeningFilters, selectionKey?: string) => void;
  onCalendar: (date?: string) => void;
  onNavigate: (target: 'today' | 'desk' | 'calendar' | 'tasks' | 'sync') => void;
  onQuickCall: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const { state, text, setText, run, dismiss } = query;

  useEffect(() => {
    if (!mode) return;
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, onClose]);

  if (!mode) return null;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!disabled && text.trim()) void run({ text });
  };

  /* 形态 1：Accordee Quick Chat 右下悬浮窗（不遮挡主页面） */
  if (mode === 'float') {
    return (
      <aside className="ac-quick-chat" role="dialog" aria-label="询问 AI 悬浮窗">
        <header className="ac-quick-chat-head">
          <div className="flex items-center gap-1.5 text-[13px] font-[440]">
            <Sparkles size={14} absoluteStrokeWidth aria-hidden="true" />
            <span>询问 AI</span>
          </div>
          <div className="flex items-center gap-1">
            {state.status !== 'idle' && (
              <button
                type="button"
                className="crm-control crm-control--ghost h-6 px-2 text-[11px]"
                onClick={dismiss}
              >
                清空
              </button>
            )}
            <button
              type="button"
              aria-label="关闭悬浮窗"
              className="crm-control crm-control--ghost crm-control--icon"
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </div>
        </header>

        <div className="ac-quick-chat-body">
          {state.status === 'idle' && (
            <p className="px-2 py-3 text-[12px] leading-relaxed text-[color:var(--muted-foreground)]">
              不离开当前页面，直接用自然语言查日程、筛客户或找人。
            </p>
          )}
          {state.status === 'loading' && (
            <p className="px-2 py-3 text-[13px] text-[color:var(--muted-foreground)]" role="status">
              正在读取符合条件的记录…
            </p>
          )}
          {state.status === 'error' && (
            <div className="space-y-2 px-2 py-2">
              <p className="text-[13px] text-[color:var(--error)]" role="alert">{state.message}</p>
              <button type="button" className="crm-control h-7" disabled={disabled} onClick={() => void run(state.request)}>
                重试查询
              </button>
            </div>
          )}
          {state.status === 'success' && (
            <OverlayResults
              result={state.result}
              disabled={disabled}
              onRetry={() => void run(state.request)}
              onEvent={onEvent}
              onCustomer={onCustomer}
              onScreening={onScreening}
              onCalendar={(d) => onCalendar(d)}
              onClose={onClose}
            />
          )}
        </div>

        <form className="ac-quick-chat-form" onSubmit={submit}>
          <input
            ref={inputRef}
            type="text"
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            placeholder={disabled ? '联网后可查询日程和客户' : '查日程，或按条件筛客户…'}
            className="crm-field h-8 flex-1 text-[13px]"
          />
          <button
            type="submit"
            aria-label="发送"
            disabled={disabled || !text.trim() || state.status === 'loading'}
            className="crm-control crm-control--primary crm-control--icon h-8 w-8"
          >
            <ArrowUp size={15} />
          </button>
        </form>
      </aside>
    );
  }

  /* 形态 2：Accordee Command Palette 居中命令弹窗（⌘K / 侧栏顶部触发） */
  return (
    <>
      <div className="ac-cmd-backdrop" onClick={onClose} />
      <div className="ac-cmd-dialog" role="dialog" aria-modal="true" aria-label="询问 AI 与快捷跳转">
        <form className="ac-cmd-head" onSubmit={submit}>
          <Sparkles size={15} absoluteStrokeWidth className="shrink-0 text-[color:var(--muted-foreground)]" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            placeholder={disabled ? '联网后可查询日程和客户' : '输入自然语言查日程、筛客户，按 Enter 发送…'}
            className="min-w-0 flex-1 bg-transparent text-[14px] text-[color:var(--foreground)] outline-none placeholder:text-[color:var(--muted-foreground)]"
          />
          {text.trim() && (
            <button
              type="submit"
              disabled={disabled || state.status === 'loading'}
              className="crm-control crm-control--primary h-7 px-2.5 text-[12px]"
            >
              发送
            </button>
          )}
          <kbd className="rounded-[4px] bg-[var(--kbd-bg)] px-1.5 py-0.5 text-[11px] text-[color:var(--muted-foreground)]">
            Esc
          </kbd>
        </form>

        <div className="ac-cmd-body">
          {state.status === 'loading' && (
            <p className="px-3 py-4 text-[13px] text-[color:var(--muted-foreground)]" role="status">
              正在查询…
            </p>
          )}
          {state.status === 'error' && (
            <div className="flex items-center justify-between gap-2 px-3 py-3">
              <p className="text-[13px] text-[color:var(--error)]" role="alert">{state.message}</p>
              <button type="button" className="crm-control h-7" disabled={disabled} onClick={() => void run(state.request)}>
                重试
              </button>
            </div>
          )}
          {state.status === 'success' && (
            <div className="p-2">
              <OverlayResults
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

          {/* Quick Jump Commands */}
          <div className="border-t border-[var(--card-border)] p-2" style={{ borderTopWidth: '0.5px' }}>
            <div className="px-2 pb-1 text-[11px] text-[color:var(--muted-foreground)]">快捷跳转</div>
            <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
              {([
                ['today', 'Today 首页', CalendarDays],
                ['desk', '客户工作台', UsersRound],
                ['calendar', '工作日历', CalendarRange],
                ['tasks', '全部待办', ListChecks],
                ['sync', '连接与同步', Settings],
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
                  <Icon size={14} absoluteStrokeWidth />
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
                <Phone size={14} absoluteStrokeWidth />
                <span className="truncate">记通话</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
