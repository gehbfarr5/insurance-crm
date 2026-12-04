import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CalendarRange,
  Check,
  Command,
  Compass,
  NotebookPen,
  Phone,
  RotateCcw,
  UsersRound,
} from 'lucide-react';
import type {
  CalendarEntry,
  IntakePreview,
  IntakeReceipt,
  TodayQueryResult,
  TodayScreeningFilters,
} from '@insurance-crm/shared';
import { req } from '../api.js';
import { dayKey, dayLabel, eventDay, eventKey, eventTime } from '../lib/today-date.js';
import type { TodayQuery } from '../lib/useTodayQuery.js';
import { AgentSendButton } from './AgentSendButton.js';
import { destLabels } from './IntakePanel.js';
import { chosenProvider } from './ProviderChoice.js';

type AgentModule = 'write' | 'screen' | 'calendar' | 'call' | 'jump';

const monthDay = (day: string) => dayLabel(day, { month: 'long', day: 'numeric' });
const calls = {
  never_called: '从未外呼',
  exclude_7d: '排除近 7 天已外呼',
  exclude_rejected: '排除曾拒绝',
  invited: '曾应邀',
};

const WRITE_INTENT_RE =
  /^(记|记录|帮我记|约|预约|建|新建|创建|添加|提醒|待办|备忘|写|登记|安排|改期|取消|拜访|刚打完|刚联系|明天|后天|下周|周[一二三四五六日天]).*(约|见面|面谈|检视|提醒|回访|备忘|记录|待办|安排|发|寄|补|改到|取消|通话|联系)/;
const WRITE_VERB_START_RE = /^(记一笔|记录|帮我记|新建|创建|添加|提醒我|安排|登记|写备忘|写跟进|建待办|建日程)/;

function looksLikeWriteIntent(input: string): boolean {
  const s = input.trim();
  if (!s) return false;
  if (/^(查|找|搜|看|筛|列出|有哪些|有没有|多少)/.test(s)) return false;
  return WRITE_VERB_START_RE.test(s) || WRITE_INTENT_RE.test(s);
}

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

function fmtIsoShort(value?: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.valueOf())) return value;
  return d.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

const JUMP_ITEMS = [
  { id: 'today' as const, name: 'Today 首页', tag: '工作台', dot: 'var(--muted-foreground)', meta: 'Agent 第一入口 · 工作日程 · 待跟进 · 工作备忘' },
  { id: 'desk' as const, name: '客户工作台', tag: '工作台', dot: 'var(--muted-foreground)', meta: '高密度客户列表 · 右侧筛选抽屉 · 左右分栏档案' },
  { id: 'calendar' as const, name: '工作日历', tag: 'iCloud', dot: 'var(--info)', meta: '日 / 周 / 月日程视图与活动记录' },
  { id: 'tasks' as const, name: '全部待办', tag: 'iCloud · CRM', dot: 'var(--warning)', meta: '逾期 / 今天 / 以后 / 已完成跟进事项' },
  { id: 'sync' as const, name: '设置 · 连接与同步', tag: '系统', dot: 'var(--muted-foreground)', meta: '模型提供方、Apple iCloud、Google 备用与回写队列' },
];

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
  onSaved,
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
  onSaved: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const { state, text, setText, run, dismiss } = query;

  // Zero-preselection by default: null means Agent auto-detects intent
  const [pinnedMode, setPinnedMode] = useState<AgentModule | null>(null);
  const [activeSurface, setActiveSurface] = useState<'idle' | 'query' | 'write'>('idle');
  const [selectedRow, setSelectedRow] = useState(0);

  // In-modal Write Preview state (uses real /api/v1/intake/preview & /confirm)
  const [writeBusy, setWriteBusy] = useState(false);
  const [writeError, setWriteError] = useState('');
  const [writeDraft, setWriteDraft] = useState<IntakePreview | null>(null);
  const [writeSelectedIds, setWriteSelectedIds] = useState<string[]>([]);
  const [writeReceipts, setWriteReceipts] = useState<IntakeReceipt[]>([]);
  const [writeFlashKey, setWriteFlashKey] = useState(0);

  const resetAll = useCallback(() => {
    dismiss();
    setText('');
    setPinnedMode(null);
    setActiveSurface('idle');
    setSelectedRow(0);
    setWriteDraft(null);
    setWriteSelectedIds([]);
    setWriteReceipts([]);
    setWriteError('');
  }, [dismiss, setText]);

  const runWritePreview = useCallback(async (inputText: string) => {
    const cleanText = inputText.trim();
    if (!cleanText || disabled) return;
    setActiveSurface('write');
    setWriteBusy(true);
    setWriteError('');
    setWriteReceipts([]);
    try {
      const provider = chosenProvider();
      const preview = await req<IntakePreview>('api/v1/intake/preview', {
        method: 'POST',
        body: JSON.stringify({
          text: cleanText,
          ...(provider === 'manual' ? {} : { provider }),
          ...(writeDraft ? { draft_id: writeDraft.draft_id, revision: writeDraft.revision } : {}),
        }),
      });
      setWriteDraft(preview);
      setWriteSelectedIds(preview.items.filter((i) => i.ready).map((i) => i.id));
      setWriteFlashKey((k) => k + 1);
    } catch (err) {
      setWriteError(err instanceof Error ? err.message : String(err));
    } finally {
      setWriteBusy(false);
    }
  }, [disabled, writeDraft]);

  const confirmWrite = useCallback(async () => {
    if (!writeDraft || !writeSelectedIds.length || writeBusy || disabled) return;
    setWriteBusy(true);
    setWriteError('');
    try {
      const result = await req<{ items: IntakeReceipt[] }>('api/v1/intake/confirm', {
        method: 'POST',
        body: JSON.stringify({
          draft_id: writeDraft.draft_id,
          revision: writeDraft.revision,
          item_ids: writeSelectedIds,
          confirmed: true,
          delivery_mode: 'direct',
        }),
      });
      setWriteReceipts(result.items);
      setWriteSelectedIds([]);
      onSaved();
    } catch (err) {
      setWriteError('尚未取得写入回执：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setWriteBusy(false);
    }
  }, [writeDraft, writeSelectedIds, writeBusy, disabled, onSaved]);

  const runQuery = useCallback(async (inputText: string) => {
    const cleanText = inputText.trim();
    if (!cleanText || disabled) return;
    setActiveSurface('query');
    setSelectedRow(0);
    await run({ text: cleanText });
  }, [disabled, run]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) {
      // If user hits Enter on an active list row, open that row
      if (pinnedMode === 'jump') {
        const target = JUMP_ITEMS[selectedRow];
        if (target) {
          onNavigate(target.id);
          onClose();
        }
      }
      return;
    }
    if (pinnedMode === 'write') {
      void runWritePreview(trimmed);
      return;
    }
    if (pinnedMode === 'screen' || pinnedMode === 'calendar') {
      void runQuery(trimmed);
      return;
    }
    if (pinnedMode === 'call') {
      onClose();
      onQuickCall();
      return;
    }
    // Zero-preselection auto-routing
    if (activeSurface === 'write' && writeDraft && !writeReceipts.length) {
      void runWritePreview(trimmed);
    } else if (looksLikeWriteIntent(trimmed)) {
      void runWritePreview(trimmed);
    } else {
      void runQuery(trimmed);
    }
  };

  // Determine which pill appears highlighted (pinned by user OR auto-detected from active result)
  const detectedMode: AgentModule | null =
    pinnedMode ??
    (activeSurface === 'write'
      ? 'write'
      : activeSurface === 'query' && state.status === 'success'
        ? state.result.kind === 'calendar'
          ? 'calendar'
          : state.result.kind === 'screening'
            ? 'screen'
            : null
        : null);

  // Active selectable list length for keyboard navigation
  const activeListCount =
    pinnedMode === 'jump'
      ? JUMP_ITEMS.length
      : activeSurface === 'query' && state.status === 'success'
        ? state.result.kind === 'calendar'
          ? Math.min(state.result.calendar.items.length, 6)
          : state.result.kind === 'screening'
            ? Math.min(state.result.items.length, 6)
            : 0
        : 0;

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (activeListCount > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        setSelectedRow((prev) => (prev + (e.key === 'ArrowDown' ? 1 : -1) + activeListCount) % activeListCount);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, activeListCount]);

  if (!open) return null;

  const placeholder = disabled
    ? '联网后可使用 AI 助手'
    : pinnedMode === 'write' || (activeSurface === 'write' && writeDraft)
      ? writeDraft
        ? '预览不对？直接用自然语言改写后按 Return 原地刷新…'
        : '描述要记录的事项，如「明天下午 3 点约林婉清在凯德做保单检视」…'
      : pinnedMode === 'screen'
        ? '输入筛客条件，如「白云区女性未外呼客户」…'
        : pinnedMode === 'calendar'
          ? '输入日期或范围查日程，如「本周有什么安排」…'
          : pinnedMode === 'jump'
            ? '使用 ↑ ↓ 选择页面，按 Return 直达…'
            : '直接说你要查日程、筛客户，还是记录事项…';

  const togglePill = (mod: AgentModule) => {
    if (mod === 'call') {
      onClose();
      onQuickCall();
      return;
    }
    setSelectedRow(0);
    setPinnedMode((prev) => (prev === mod ? null : mod));
    inputRef.current?.focus({ preventScroll: true });
  };

  const renderQueryList = (result: TodayQueryResult) => {
    if (result.kind === 'clarify') {
      return (
        <div className="space-y-2.5 px-2 py-1">
          <div className="ac-flash-row rounded-[10px] bg-[var(--surface-subtle)] px-3.5 py-3 text-[13px] text-[color:var(--foreground)]">
            {result.question}
          </div>
          <div className="flex items-center justify-end gap-2">
            <button type="button" className="crm-control h-7 text-[12px]" onClick={() => void runWritePreview(text)}>
              改按写入预览
            </button>
          </div>
        </div>
      );
    }

    if (result.kind === 'calendar') {
      const { calendar } = result;
      const items = calendar.items.slice(0, 6);
      return (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 px-2">
            <span className="tnum text-[12px] text-[color:var(--muted-foreground)]">
              日程结果：{monthDay(result.from)} 至 {monthDay(result.through)} · iCloud 工作日历
              {calendar.status === 'ready' && `（${calendar.items.length} 项）`}
            </span>
            <div className="flex items-center gap-2">
              <button type="button" className="crm-link text-[12px]" onClick={() => void runWritePreview(text)}>
                改按写入预览
              </button>
              <button
                type="button"
                className="crm-link text-[12px]"
                onClick={() => {
                  onCalendar(result.from);
                  onClose();
                }}
              >
                打开完整日历 →
              </button>
            </div>
          </div>

          {calendar.status !== 'ready' ? (
            <div className="mx-2 flex items-center justify-between gap-2 rounded-[10px] bg-[var(--error-bg)] px-3.5 py-2.5 text-[13px] text-[color:var(--error)]">
              <span>{calendar.message ?? '工作日历暂未读到。'}</span>
              <button type="button" className="crm-control h-7" disabled={disabled} onClick={() => void runQuery(text)}>重试</button>
            </div>
          ) : items.length === 0 ? (
            <p className="px-3 py-5 text-center text-[13px] text-[color:var(--muted-foreground)]">这段时间没有已约日程。</p>
          ) : (
            <div className="space-y-0.5">
              {items.map((ev, idx) => {
                const active = idx === selectedRow;
                return (
                  <div
                    key={eventKey(ev)}
                    onMouseEnter={() => setSelectedRow(idx)}
                    onClick={() => {
                      onEvent(ev);
                      onClose();
                    }}
                    className={`ac-cmd-row ${active ? 'ac-cmd-row--active' : ''}`}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-[440] text-[color:var(--foreground)]">{ev.title}</div>
                      <div className="tnum mt-0.5 flex items-center gap-1.5 truncate text-[12px] text-[color:var(--muted-foreground)]">
                        <span className="size-1.5 shrink-0 rounded-full bg-[var(--info)]" />
                        <span>iCloud</span>
                        <span>·</span>
                        <span>{monthDay(eventDay(ev))} {eventTime(ev)}</span>
                        {ev.location && <><span>·</span><span className="truncate">{ev.location}</span></>}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {active && <span className="ac-cmd-select-btn">查看</span>}
                      <span className="ac-cmd-num-key">{idx + 1}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      );
    }

    const chips = screeningChips(result.filters);
    const items = result.items.slice(0, 6);
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 px-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[12px] text-[color:var(--muted-foreground)]">筛客结果：</span>
            {chips.map((c) => (
              <span
                key={c}
                className="inline-flex h-5 items-center rounded-[4px] border border-[var(--card-border)] bg-[var(--surface-subtle)] px-1.5 text-[11px] text-[color:var(--foreground)]"
                style={{ borderWidth: '0.5px' }}
              >
                {c}
              </span>
            ))}
            <span className="tnum text-[12px] text-[color:var(--muted-foreground)]">共 {result.total} 位</span>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className="crm-link text-[12px]" onClick={() => void runWritePreview(text)}>
              改按写入预览
            </button>
            <button
              type="button"
              className="crm-link text-[12px]"
              disabled={disabled}
              onClick={() => {
                onScreening(result.filters, result.selection_key);
                onClose();
              }}
            >
              在客户页查看全部 →
            </button>
          </div>
        </div>

        {items.length === 0 ? (
          <p className="px-3 py-5 text-center text-[13px] text-[color:var(--muted-foreground)]">
            没有符合当前条件的客户，可在顶部改写条件后按 Return 重新筛选。
          </p>
        ) : (
          <div className="space-y-0.5">
            {items.map((c, idx) => {
              const active = idx === selectedRow;
              return (
                <div
                  key={c.id}
                  onMouseEnter={() => setSelectedRow(idx)}
                  onClick={() => {
                    if (disabled) return;
                    onCustomer(c.id);
                    onClose();
                  }}
                  className={`ac-cmd-row ${active ? 'ac-cmd-row--active' : ''}`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-[14px] font-[440] text-[color:var(--foreground)]">{c.name}</div>
                    <div className="tnum mt-0.5 flex items-center gap-1.5 truncate text-[12px] text-[color:var(--muted-foreground)]">
                      <span className="size-1.5 shrink-0 rounded-full bg-[var(--success)]" />
                      <span>
                        {[c.gender, c.age != null && `${c.age} 岁`, c.last_call_at ? `上次外呼 ${monthDay(dayKey(c.last_call_at))}` : '暂无外呼记录']
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {active && <span className="ac-cmd-select-btn">打开</span>}
                    <span className="ac-cmd-num-key">{idx + 1}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="ac-cmd-backdrop" onClick={onClose} />
      <div className="ac-cmd-dialog" role="dialog" aria-modal="true" aria-label="AI 助手">
        {/* Row 1: Accordee 54px Borderless Top Input Row + RETURN Keycap */}
        <form className="ac-cmd-input-row" onSubmit={handleSubmit}>
          <Command size={16} strokeWidth={1.85} className="shrink-0 text-[color:var(--muted-foreground)]" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
            placeholder={placeholder}
            className="ac-cmd-input"
          />
          {(activeSurface !== 'idle' || text.trim()) && (
            <button
              type="button"
              aria-label="清空"
              title="清空重置"
              onClick={() => {
                resetAll();
                inputRef.current?.focus({ preventScroll: true });
              }}
              className="ac-bar-icon-btn"
            >
              <RotateCcw size={14} strokeWidth={2} />
            </button>
          )}
          <AgentSendButton
            variant="docked"
            ready={Boolean(text.trim())}
            busy={writeBusy || state.status === 'loading'}
            disabled={disabled}
            title="发送 (Enter)"
            ariaLabel="发送指令"
          />
        </form>

        {/* Row 2: Accordee In-Modal Module Pills (Zero-Preselect by Default) */}
        <div className="ac-cmd-pills" role="group" aria-label="可选处理模式">
          {([
            ['write', '智能写入', NotebookPen],
            ['screen', '筛客户', UsersRound],
            ['calendar', '查日程', CalendarRange],
            ['call', '记通话', Phone],
          ] as const).map(([id, label, Icon]) => {
            const active = detectedMode === id;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                disabled={disabled}
                onClick={() => togglePill(id)}
                className={`ac-mod-pill ${active ? 'ac-mod-pill--active' : ''}`}
              >
                <Icon size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}
          <span className="ac-cmd-pill-sep" aria-hidden="true" />
          <button
            type="button"
            aria-pressed={pinnedMode === 'jump'}
            onClick={() => togglePill('jump')}
            className={`ac-mod-pill ${pinnedMode === 'jump' ? 'ac-mod-pill--active' : ''}`}
          >
            <Compass size={14} strokeWidth={1.9} aria-hidden="true" />
            <span>去页面</span>
          </button>
        </div>

        {/* Row 3: Stage Area (In-Place Write Preview / Query Results / Quick Jump) */}
        <div className="ac-cmd-stage">
          {pinnedMode === 'jump' && (
            <div className="space-y-0.5">
              <div className="px-2 pb-1.5 text-[12px] text-[color:var(--muted-foreground)]">快捷跳转页面：</div>
              {JUMP_ITEMS.map((item, idx) => {
                const active = idx === selectedRow;
                return (
                  <div
                    key={item.id}
                    onMouseEnter={() => setSelectedRow(idx)}
                    onClick={() => {
                      if (disabled && item.id !== 'today' && item.id !== 'sync') return;
                      onNavigate(item.id);
                      onClose();
                    }}
                    className={`ac-cmd-row ${active ? 'ac-cmd-row--active' : ''}`}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-[440] text-[color:var(--foreground)]">{item.name}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 truncate text-[12px] text-[color:var(--muted-foreground)]">
                        <span className="size-1.5 shrink-0 rounded-full" style={{ background: item.dot }} />
                        <span>{item.tag}</span>
                        <span>·</span>
                        <span className="truncate">{item.meta}</span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {active && <span className="ac-cmd-select-btn">进入</span>}
                      <span className="ac-cmd-num-key">{idx + 1}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Write Preview Surface */}
          {pinnedMode !== 'jump' && activeSurface === 'write' && (
            <div className="space-y-3 px-2" key={writeFlashKey}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] text-[color:var(--muted-foreground)]">
                  写入预览（核对并点「确认写入」前不会改动任何真实数据）
                </span>
                <div className="flex items-center gap-2.5">
                  <button type="button" className="crm-link text-[12px]" onClick={() => void runQuery(text)}>
                    改按查筛执行
                  </button>
                  <button
                    type="button"
                    className="crm-link text-[12px]"
                    onClick={() => {
                      const t = text.trim() || undefined;
                      onClose();
                      onOpenIntake(t);
                    }}
                  >
                    详细编辑 →
                  </button>
                </div>
              </div>

              {writeBusy && !writeDraft && (
                <div className="space-y-2 py-2" role="status">
                  <div className="h-10 rounded-[10px] bg-[var(--surface-subtle)]" />
                  <div className="h-10 w-4/5 rounded-[10px] bg-[var(--surface-subtle)]" />
                </div>
              )}

              {writeError && (
                <div role="alert" className="rounded-[10px] bg-[var(--error-bg)] px-3.5 py-2.5 text-[13px] text-[color:var(--error)]">
                  {writeError}
                </div>
              )}

              {writeDraft && writeDraft.items.length > 0 && (
                <div className="space-y-2">
                  {writeDraft.items.map((item) => {
                    const checked = writeSelectedIds.includes(item.id);
                    const receipt = writeReceipts.find((r) => r.id === item.id);
                    const timeText = item.start
                      ? `${fmtIsoShort(item.start)}${item.end ? ' – ' + fmtIsoShort(item.end) : ''}`
                      : item.due_at
                        ? `到期 ${fmtIsoShort(item.due_at)}`
                        : '';
                    return (
                      <div
                        key={item.id}
                        className="ac-flash-row rounded-[10px] bg-[var(--surface-subtle)] p-3.5 text-[13px]"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <label className="flex min-w-0 cursor-pointer items-start gap-2.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!item.ready || Boolean(receipt) || writeBusy}
                              onChange={(e) => {
                                setWriteSelectedIds((prev) =>
                                  e.target.checked ? [...prev, item.id] : prev.filter((id) => id !== item.id),
                                );
                              }}
                              className="mt-1 shrink-0"
                            />
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-[440] text-[color:var(--foreground)]">
                                  {destLabels[item.destination] ?? item.destination}
                                </span>
                                {item.target_label && (
                                  <span className="text-[12px] text-[color:var(--muted-foreground)]">
                                    · {item.target_label}
                                  </span>
                                )}
                                {timeText && (
                                  <span className="tnum text-[12px] text-[color:var(--muted-foreground)]">
                                    · {timeText}
                                  </span>
                                )}
                              </div>
                              {item.title && <div className="font-[440]">{item.title}</div>}
                              {item.body && (
                                <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[color:var(--text-subtle)]">
                                  {item.body}
                                </p>
                              )}
                              {item.message && (
                                <p className="text-[12px] text-[color:var(--warning)]">{item.message}</p>
                              )}
                            </div>
                          </label>
                          {receipt && (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--success-bg)] px-2 py-0.5 text-[12px] text-[color:var(--success)]">
                              <Check size={12} />
                              {receipt.status === 'verified' ? '已写入' : receipt.status}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  <div className="flex items-center justify-between pt-1">
                    <span className="text-[12px] text-[color:var(--muted-foreground)]">
                      {writeReceipts.length > 0
                        ? '写入已完成，可关闭或输入下一条指令'
                        : '预览不对？直接在顶部输入框改写按 Return 刷新'}
                    </span>
                    <div className="flex items-center gap-2">
                      <button type="button" className="crm-control h-8" onClick={onClose}>
                        {writeReceipts.length > 0 ? '完成' : '取消'}
                      </button>
                      {writeReceipts.length === 0 && (
                        <button
                          type="button"
                          className="crm-control crm-control--primary h-8 px-3.5"
                          disabled={writeBusy || writeSelectedIds.length === 0}
                          onClick={() => void confirmWrite()}
                        >
                          {writeBusy ? '正在写入…' : `确认写入（${writeSelectedIds.length}）`}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Query Results Surface */}
          {pinnedMode !== 'jump' && activeSurface === 'query' && (
            <>
              {state.status === 'loading' && (
                <div className="space-y-2 px-2 py-2" role="status">
                  <div className="h-11 rounded-[10px] bg-[var(--surface-subtle)]" />
                  <div className="h-11 w-5/6 rounded-[10px] bg-[var(--surface-subtle)]" />
                </div>
              )}
              {state.status === 'error' && (
                <div className="mx-2 flex items-center justify-between gap-2 rounded-[10px] bg-[var(--error-bg)] px-3.5 py-2.5 text-[13px] text-[color:var(--error)]">
                  <span role="alert">{state.message}</span>
                  <button type="button" className="crm-control h-7" disabled={disabled} onClick={() => void runQuery(text)}>
                    重试
                  </button>
                </div>
              )}
              {state.status === 'success' && renderQueryList(state.result)}
            </>
          )}

          {/* Idle Surface (Clean guidance + quick jump rows, zero preselection) */}
          {pinnedMode !== 'jump' && activeSurface === 'idle' && (
            <div className="space-y-0.5">
              <div className="px-2 pb-1.5 text-[12px] text-[color:var(--muted-foreground)]">
                直接输入自然语言自动判断写入或查筛，或快速前往：
              </div>
              {JUMP_ITEMS.slice(0, 4).map((item, idx) => (
                <div
                  key={item.id}
                  onMouseEnter={() => setSelectedRow(idx)}
                  onClick={() => {
                    if (disabled && item.id !== 'today' && item.id !== 'sync') return;
                    onNavigate(item.id);
                    onClose();
                  }}
                  className={`ac-cmd-row ${idx === selectedRow ? 'ac-cmd-row--active' : ''}`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-[14px] font-[440] text-[color:var(--foreground)]">{item.name}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 truncate text-[12px] text-[color:var(--muted-foreground)]">
                      <span className="size-1.5 shrink-0 rounded-full" style={{ background: item.dot }} />
                      <span>{item.tag}</span>
                      <span>·</span>
                      <span className="truncate">{item.meta}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {idx === selectedRow && <span className="ac-cmd-select-btn">进入</span>}
                    <span className="ac-cmd-num-key">{idx + 1}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
