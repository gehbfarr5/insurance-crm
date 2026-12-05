import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import type {
  CalendarEntry, Followup, TodayAppleNote, TodayInsights, TodayResult, TodayScreeningFilters, WorkReminder,
} from '@insurance-crm/shared';
import { req } from '../api.js';
import { useTodayData, type PartFreshness } from '../lib/useTodayData.js';
import {
  clock, dayKey, dayLabel, dayOffset as offset, defaultAgenda, eventDay, eventKey, eventOverlaps, eventTime,
} from '../lib/today-date.js';
import type { TodayQuery } from '../lib/useTodayQuery.js';
import { todayTaskFilters, type TodayDetail as Detail, type TodayLocation } from '../lib/workspace-navigation.js';
import { pushToast } from '../lib/toast-bus.js';
import { DatePickerPopover, MiniMonthCalendar } from './DatePicker.js';
import { Segmented } from './Motion.js';
import { TaskCheck } from './TaskCheck.js';
import { RecentWorkPanel } from './RecentWorkPanel.js';
import { TodayAgent } from './TodayAgent.js';
import { TodayDetail } from './TodayDetail.js';
import type { IntakeStart } from './IntakePanel.js';
import './today-workspace.css';

const fullDate = { month: 'long', day: 'numeric', weekday: 'long' } as const;
const shortDate = { month: 'short', day: 'numeric' } as const;
const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
const weekDay = (key: string) => new Date(key + 'T12:00:00+08:00').getUTCDay();

function monthStart(key: string, delta: number) {
  const date = new Date(key + 'T12:00:00+08:00');
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + delta);
  return dayKey(date);
}
function weekStart(key: string) {
  return offset(key, -((weekDay(key) + 6) % 7));
}
function dueDay(value: string | null) {
  return value ? (value.length === 10 ? value : dayKey(value)) : null;
}
function dueTime(value: string | null) {
  return value ? Date.parse(value.length === 10 ? value + 'T00:00:00+08:00' : value) : Number.MAX_SAFE_INTEGER;
}
function taskGroup(due: string | null, done: boolean, today: string) {
  return done ? '已完成' : !due ? '未定日期' : due < today ? '逾期' : due === today ? '今天' : '以后';
}
type TaskRow = {
  id: string;
  title: string;
  due: string | null;
  done: boolean;
  person: string | null;
  crm?: Followup;
  native?: WorkReminder;
};

function sourceStatus({ state, updatedAt, partial, updating }: PartFreshness, name: string) {
  if (state === 'live') return null;
  const inProgress = state === 'loading' || updating;
  const time = updatedAt && dayLabel(dayKey(updatedAt), shortDate) + ' ' + clock(updatedAt);
  const displayed = partial ? '只显示已缓存的日期' : '显示上次读取的记录';
  const text = state === 'cached'
    ? name + (inProgress ? '更新中' : '暂未更新') + '，' + displayed + (time ? '（' + time + '）' : '')
    : name + (inProgress ? '读取中' : '暂未读到');
  return <p className="today-meta today-source-status" data-attention={!inProgress || undefined} role="status">{text}</p>;
}

function CardHead({ id, title, extra, action }: {
  id: string;
  title: string;
  extra?: ReactNode;
  action?: ReactNode;
}) {
  return <header className="today-card-head">
    <div className="today-card-title">
      <h2 id={id}>{title}</h2>
      {extra}
    </div>
    {action}
  </header>;
}

export function TodayPage({
  location, onView, onViewChange, onIntake, onCampaign, onScreening, onCustomer, onSource,
  onQueryScreening, query, revision, readOnly = false, active, onBack, onSaved,
}: {
  location: TodayLocation;
  onView: (location: TodayLocation) => void;
  onViewChange: (location: TodayLocation) => void;
  onIntake: (start: IntakeStart) => void;
  onCampaign: (id?: string) => void;
  onScreening: (id: string, title: string) => void;
  onCustomer: (id: string) => void;
  onSource: (source: TodayResult | null) => void;
  onQueryScreening: (filters: TodayScreeningFilters, selectionKey?: string) => void;
  query: TodayQuery;
  revision: number;
  readOnly?: boolean;
  active: boolean;
  backLabel: string;
  onBack: () => void;
  onSaved?: () => void;
}) {
  const { view, detail } = location;
  const now = new Date();
  const today = dayKey(now);
  const [preferredMode] = useState<'日' | '周'>(() =>
    window.matchMedia('(max-width: 760px)').matches ? '日' : '周');
  const mode = view === 'calendar' ? location.mode ?? preferredMode : preferredMode;
  const anchor = view === 'calendar' ? location.date ?? today : today;
  const homeDay = view === 'home' && location.date && location.date >= today && location.date < offset(today, 7)
    ? location.date : undefined;
  const key = view === 'calendar' ? anchor : homeDay ?? today;
  const [homeWeekState, setHomeWeekState] = useState({ offset: 0, dir: 0 });
  const [calDir, setCalDir] = useState(0);
  const homeWeekBegin = offset(weekStart(today), homeWeekState.offset * 7);
  const homeWeekDays = Array.from({ length: 7 }, (_, i) => offset(homeWeekBegin, i));
  const begin = view !== 'calendar' ? homeWeekBegin : mode === '月' ? weekStart(monthStart(key, 0)) : mode === '周' ? weekStart(key) : key;
  const num = view !== 'calendar' ? 14 : mode === '月' ? 42 : mode === '周' ? 7 : 1;
  const end = offset(begin, num);
  const days = Array.from({ length: num }, (_, i) => offset(begin, i));
  const setAnchor = (date: string, dir = 0) => {
    setCalDir(dir);
    onViewChange({ view: 'calendar', date, mode });
  };
  const openCalendar = (date: string) => onView({ view: 'calendar', date });
  const filter = view === 'tasks' ? location.filter ?? '未完成' : '未完成';

  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [nextDue, setNextDue] = useState<{ id: string; date: string } | null>(null);
  const [allNotes, setAllNotes] = useState(false);
  const [careFilter, setCareFilter] = useState<'all' | 'birthday' | 'policy_anniversary'>('all');
  const [insights, setInsights] = useState<TodayInsights | null>(null);
  const [agentPrefill, setAgentPrefill] = useState<{ seq: number; text: string } | null>(null);
  const detailOrigin = useRef<{ detail: Detail; trigger: HTMLElement; pointer: boolean } | null>(null);
  const afterClose = useRef<IntakeStart | null>(null);

  const sendToAgent = (promptText: string) => {
    setAgentPrefill((prev) => ({ seq: (prev?.seq ?? 0) + 1, text: promptText }));
  };

  useEffect(() => {
    if (!active || readOnly) return;
    let alive = true;
    req<TodayInsights>('api/v1/today/insights')
      .then((res) => { if (alive) setInsights(res); })
      .catch(() => { /* Graceful fallback when offline or unavailable */ });
    return () => { alive = false; };
  }, [active, readOnly, revision]);

  const { source, liveSource, serverTasks, memos, appleNotes, recentWork, campaigns, errors, freshness, refreshing, refresh } =
    useTodayData({ begin, end, revision, readOnly, active });
  useEffect(() => {
    if (active) onSource(liveSource);
  }, [active, liveSource, onSource]);
  useLayoutEffect(() => {
    if (detailOrigin.current?.detail === detail && detailOrigin.current) detailOrigin.current.pointer = false;
    if (!active || readOnly) afterClose.current = null;
    if (!detail && afterClose.current) {
      const start = afterClose.current;
      afterClose.current = null;
      onIntake(start);
    }
  }, [active, detail, onIntake, readOnly]);

  const openDetail = (selection: Detail, trigger: MouseEvent<HTMLButtonElement>) => {
    detailOrigin.current = { detail: selection, trigger: trigger.currentTarget, pointer: trigger.detail > 0 };
    setSaveError('');
    onView({ ...location, detail: selection });
  };
  const startIntake = (start: IntakeStart) => {
    if (readOnly) return;
    if (detail) {
      afterClose.current = start;
      onBack();
    } else onIntake(start);
  };

  const original = source?.reminders.items ?? [];
  const nativeIds = new Set(original.map(t => t.id));
  const linkedIds = new Set(original.flatMap(t => t.followup_id ? [t.followup_id] : []));
  const tasks: TaskRow[] = [
    ...original.map(t => ({
      id: 'apple:' + t.id, title: t.title, due: t.due_at, done: t.completed, person: t.customer_id, native: t,
    })),
    ...serverTasks.filter(t => !linkedIds.has(t.id) &&
      !(t.icloud_reminder_id && nativeIds.has(t.icloud_reminder_id)) && t.status !== 'cancelled')
      .map(t => ({
        id: 'crm:' + t.id, title: t.title, due: t.due_at, done: t.status === 'done', person: t.customer_id, crm: t,
      })),
  ];
  tasks.sort((a, b) => Number(a.done) - Number(b.done) || dueTime(a.due) - dueTime(b.due) ||
    a.title.localeCompare(b.title, 'zh-CN'));
  const groups: Record<ReturnType<typeof taskGroup>, TaskRow[]> = {
    逾期: [], 今天: [], 以后: [], 未定日期: [], 已完成: [],
  };
  for (const task of tasks) groups[taskGroup(dueDay(task.due), task.done, today)].push(task);
  const pending = tasks.filter(task => !task.done);
  const due = [...groups.逾期, ...groups.今天];
  const homeTasks = due.length ? due.slice(0, 2) : groups.以后.slice(0, 1);
  const filtered = filter === '全部' ? tasks : filter === '未完成' ? pending : groups[filter];
  const tasksReady = freshness.reminders.state === 'live' && freshness.tasks.state === 'live';

  const events = source?.calendar.items ?? [];
  const useDefaultAgenda = view === 'home' && !homeDay;
  const summary = useDefaultAgenda ? defaultAgenda(events, now) : undefined;
  const selectedEvents = summary ? summary.todayEvents : events.filter(event => eventOverlaps(event, key));
  const nextEvent = summary?.next;
  const notes = [
    ...appleNotes.map(note => ({
      source: 'apple' as const, id: note.note_id, timestamp: note.modified_at, title: note.title, body: note.body, note,
    })),
    ...memos.map(note => ({
      source: 'crm' as const, id: note.id, timestamp: note.created_at, title: note.title || '工作备忘', body: note.body, note,
    })),
  ].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

  function nativeTask(task: TaskRow, status: 'done' | 'open', dueDate: string | null) {
    if (!task.native) return;
    startIntake({
      text: (status === 'done' ? '完成' : '改期') + ' iCloud 原提醒「' + task.title + '」',
      item: {
        destination: 'icloud_reminder', operation: 'update', target_id: task.native.id, title: task.title,
        body: task.native.notes, status, due_at: dueDate,
        ...(task.person ? { customer_id: task.person } : {}),
      },
    });
  }

  async function changeCrm(task: TaskRow, status: 'done' | 'open', dueDate?: string) {
    if (readOnly || !task.crm || task.crm.icloud_reminder_id || lock.current) return;
    lock.current = true;
    setBusy(true);
    setSaveError('');
    try {
      const result = await req<Followup>('api/v1/followups/' + task.crm.id, {
        method: 'PATCH', body: JSON.stringify({
          expected_version: task.crm.version, destination: 'crm_only', status,
          ...(dueDate ? { due_at: new Date(dueDate + 'T00:00:00+08:00').toISOString() } : {}),
        }),
      });
      const read = await req<Followup[]>('api/v1/followups?customer_id=' + task.crm.customer_id);
      if (!read.some(row => row.id === result.id && row.status === status && (!dueDate || dueDay(row.due_at) === dueDate))) {
        throw new Error('原待办尚未读回，请刷新核对。');
      }
      refresh();
      pushToast({ text: status === 'done' ? '已完成 CRM 待办' : 'CRM 待办已改期', durationMs: 2800 });
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function openNote(note: TodayAppleNote, operation: 'update' | 'delete') {
    startIntake({
      text: (operation === 'delete' ? '移至最近删除' : '更新') + ' iCloud 备忘录「' + note.title + '」',
      item: {
        destination: 'apple_note', operation, target_id: note.note_id, etag: note.etag, title: note.title, body: note.body,
      },
    });
  }

  const eventRow = (event: CalendarEntry, dated = false) => <li key={eventKey(event)}>
    <button className="today-result-row today-agenda-row" onClick={trigger => openDetail({ kind: 'event', event }, trigger)}>
      <time dateTime={event.start}>{eventTime(event)}</time>
      <span><strong>{event.title}</strong><small>{[dated && dayLabel(eventDay(event), fullDate), event.status === 'cancelled' && '已取消',
        event.location].filter(Boolean).join(' · ')}</small></span>
      <ChevronRight size={16} absoluteStrokeWidth aria-hidden="true" />
    </button>
  </li>;

  function taskRow(task: TaskRow) {
    const due = dueDay(task.due);
    const group = taskGroup(due, task.done, today);
    const caption = !due || due === today ? group : dayLabel(due, shortDate);
    const exactTime = task.due && task.due.length > 10 && !task.native?.all_day ? ' ' + clock(task.due) : '';
    return <li className="today-task-row" key={task.id}>
      <TaskCheck
        done={task.done} disabled={readOnly || busy || Boolean(task.crm?.icloud_reminder_id && !task.native)}
        label={(task.done ? '已完成：' : task.native ? '预览完成原提醒：' : '完成 CRM 待办：') + task.title}
        onComplete={() => task.native ? nativeTask(task, 'done', task.due) : void changeCrm(task, 'done')}
      />
      <button className="today-result-row" onClick={trigger => {
        setNextDue(null);
        openDetail({ kind: 'task', id: task.id }, trigger);
      }}>
        <span><strong>{task.title}</strong><small>{task.native ? 'iCloud 提醒事项' : 'CRM 待办'}{exactTime}</small></span>
        <span className="today-tag" data-tone={group === '逾期' ? 'amber' : undefined}>
          {group === '逾期' || task.done ? group : caption}
        </span>
      </button>
    </li>;
  }

  const calendarSource = freshness.calendar.state === 'live' ? 'iCloud' : undefined;
  const agenda = <>
    {sourceStatus(freshness.calendar, 'iCloud 工作日历')}
    {view !== 'home' && <h3 className="today-section-date today-card-title">
      {dayLabel(key, fullDate)}{calendarSource && <span className="today-card-source">{calendarSource}</span>}
    </h3>}
    {nextEvent && <p className="today-meta today-next">下一项日程</p>}
    {(nextEvent || selectedEvents.length > 0) && <ul className="today-rows">
      {nextEvent ? eventRow(nextEvent, true) : selectedEvents.map(event => eventRow(event))}
    </ul>}
    {freshness.calendar.state === 'live' && !nextEvent && selectedEvents.length === 0 && (
      <p className="today-empty">{useDefaultAgenda ? '接下来两周暂无已约日程。' : '当天没有已约日程。'}</p>
    )}
  </>;
  const taskSources = <>
    {sourceStatus(freshness.reminders, 'iCloud 工作提醒')}
    {sourceStatus(freshness.tasks, 'CRM 待办')}
  </>;
  const saveFailure = saveError && <p role="alert" className="today-error">待办保存失败 · {saveError}</p>;

  function detailContent(selection: Detail): { title: string; body: ReactNode } {
    if (selection.kind === 'event') {
      const event = events.find(item => eventKey(item) === eventKey(selection.event)) ?? selection.event;
      const binding = campaigns.find(c => c.event_binding?.calendar_id === event.calendar_id &&
        c.event_binding?.event_uid === event.uid && (c.event_binding?.recurrence_id ?? '') === (event.recurrence_id ?? ''));
      return { title: event.title, body: <>
        <p className="today-meta">{dayLabel(eventDay(event), fullDate)} · {eventTime(event)} · iCloud 工作日历</p>
        {event.location && <p className="today-detail-text">{event.location}</p>}
        {event.status === 'cancelled' && <span className="today-tag">已取消</span>}
        {event.description && <><h3>日历备注</h3><p className="today-detail-text">{event.description}</p></>}
        <div className="today-detail-actions">
          {binding && <button className="crm-control" disabled={readOnly} onClick={() => onCampaign(binding.id)}>打开原活动与成员</button>}
          {event.editable ? <button className="crm-control" disabled={readOnly} onClick={() => startIntake({
            text: '更新 iCloud 原日程「' + event.title + '」',
            item: {
              destination: 'icloud_calendar', operation: 'update', target_id: event.id, etag: event.etag ?? undefined,
              title: event.title, body: event.description, start: event.start, end: event.end,
            },
          })}>改期、补备注或取消</button> : <span className="today-meta">原事件只读</span>}
        </div>
      </> };
    }
    if (selection.kind === 'task') {
      const task = tasks.find(item => item.id === selection.id);
      if (task) {
        const date = nextDue?.id === task.id ? nextDue.date : dueDay(task.due) ?? '';
        const linked = task.crm?.icloud_reminder_id && !task.native;
        return { title: task.title, body: <>
          <p className="today-meta">{task.native ? 'iCloud 提醒事项' : 'CRM 待办'} · {taskGroup(dueDay(task.due), task.done, today)}
            {task.due && ' · ' + dayLabel(dueDay(task.due)!, fullDate)}</p>
          {(task.native?.notes || task.crm?.notes) && <p className="today-detail-text">{task.native?.notes ?? task.crm?.notes}</p>}
          {linked && <p className="today-meta">原 iCloud 提醒尚未读到，完成或改期需先核对原项。</p>}
          {saveFailure}
          <div className="today-detail-actions">
            {task.person && <button className="crm-control" disabled={readOnly} onClick={() => onCustomer(task.person!)}>原客户</button>}
            {!task.done && !linked && <>
              <DatePickerPopover
                value={date}
                disabled={readOnly}
                ariaLabel="新到期日期"
                onChange={(next) => setNextDue({ id: task.id, date: next })}
              />
              <button className="crm-control" disabled={readOnly || !date || busy}
                onClick={() => task.native ? nativeTask(task, 'open', date) : void changeCrm(task, 'open', date)}>改期</button>
            </>}
          </div>
        </> };
      }
    } else {
      const item = notes.find(note => note.id === selection.id && note.source === selection.source);
      if (item) return { title: item.title, body: <>
        <p className="today-meta">{item.source === 'apple' ? 'iCloud 备忘录' : 'CRM 工作备忘'} · {dayLabel(dayKey(item.timestamp), fullDate)}</p>
        <p className="today-detail-text">{item.body}</p>
        <div className="today-detail-actions">
          {item.source === 'apple' ? <>
            <button className="crm-control" disabled={readOnly || freshness.appleNotes.state !== 'live'}
              onClick={() => openNote(item.note, 'update')}>编辑</button>
            <button className="crm-control" disabled={readOnly || freshness.appleNotes.state !== 'live'}
              onClick={() => openNote(item.note, 'delete')}>移至最近删除</button>
          </> : item.note.customer_id && (
            <button className="crm-control" disabled={readOnly} onClick={() => onCustomer(item.note.customer_id!)}>原客户</button>
          )}
        </div>
      </> };
    }
    return { title: '原记录暂未读到', body: <div className="today-detail-actions">
      <button className="crm-control" disabled={readOnly || refreshing} onClick={refresh}>刷新数据</button>
    </div> };
  }

  const visibleDetail = active && detail ? detailContent(detail) : null;
  const origin = detailOrigin.current?.detail === detail ? detailOrigin.current : null;
  const refreshControl = <button className="crm-control crm-control--ghost crm-control--icon" aria-label="刷新数据" title="刷新 Today 数据"
    aria-busy={refreshing} disabled={readOnly || refreshing} onClick={refresh}>
    <RefreshCw size={17} absoluteStrokeWidth aria-hidden="true" />
  </button>;
  return <div className="today-workspace" data-view={view}>
    {view !== 'home' && <header className="today-page-head">
      <div className="today-page-title">
        <h1>{view === 'calendar' ? '工作日历' : '全部待办'}</h1>
      </div>
      {refreshControl}
    </header>}
    {view === 'home' && <TodayAgent query={query} disabled={readOnly} prefill={agentPrefill}
      onEvent={(event, trigger) => openDetail({ kind: 'event', event }, trigger)}
      onCustomer={onCustomer} onScreening={onQueryScreening} onCalendar={openCalendar} onSaved={onSaved} />}
    {errors['设备缓存'] && <p className="today-meta" role="status">设备缓存 · {errors['设备缓存']}</p>}
    {detail?.kind !== 'task' && saveFailure}
    {view === 'home' && (
      <div className="today-dash-grid">
        {/* Layer 1: 4 Accordee Dashboard KPI Cards with Sparklines */}
        <button type="button" className="today-kpi-card" onClick={() => openCalendar(key)}>
          <span className="today-kpi-label">今日日程</span>
          <div className="today-kpi-mid">
            <strong className="today-kpi-val">{events.filter(e => eventOverlaps(e, today)).length}</strong>
            <svg className="today-kpi-spark" viewBox="0 0 68 22" aria-hidden="true">
              <polyline fill="none" stroke="var(--muted-foreground)" strokeWidth="1.4" strokeOpacity="0.65" points="2,18 14,14 26,16 38,9 50,11 64,5" />
              <circle cx="64" cy="5" r="2.4" fill="var(--foreground)" />
            </svg>
          </div>
          <span className="today-kpi-sub">
            {nextEvent ? `下一场 ${eventTime(nextEvent)}` : selectedEvents[0] ? `首场 ${eventTime(selectedEvents[0])}` : '暂无安排'}
          </span>
        </button>

        <button type="button" className="today-kpi-card" onClick={() => onView({ view: 'tasks' })}>
          <span className="today-kpi-label">待跟进</span>
          <div className="today-kpi-mid">
            <strong className="today-kpi-val">{pending.length}</strong>
            <svg className="today-kpi-spark" viewBox="0 0 68 22" aria-hidden="true">
              <polyline fill="none" stroke="var(--muted-foreground)" strokeWidth="1.4" strokeOpacity="0.65" points="2,8 16,10 30,13 44,11 56,15 64,14" />
              <circle cx="64" cy="14" r="2.4" fill={groups.逾期.length > 0 ? 'var(--warning)' : 'var(--foreground)'} />
            </svg>
          </div>
          <span className="today-kpi-sub" data-tone={groups.逾期.length > 0 ? 'warn' : undefined}>
            {groups.逾期.length > 0 ? `${groups.逾期.length} 项已逾期` : groups.今天.length > 0 ? `${groups.今天.length} 项今天到期` : '状态正常'}
          </span>
        </button>

        <button type="button" className="today-kpi-card" onClick={() => {
          document.getElementById('today-care-title')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }}>
          <span className="today-kpi-label">近 30 天续期 / 周年</span>
          <div className="today-kpi-mid">
            <strong className="today-kpi-val">
              {insights ? insights.upcoming_renewals_30d.count : '—'}
              {insights && <span className="today-kpi-unit">单</span>}
            </strong>
            <svg className="today-kpi-spark" viewBox="0 0 68 22" aria-hidden="true">
              <polyline fill="none" stroke="var(--muted-foreground)" strokeWidth="1.4" strokeOpacity="0.65" points="2,19 16,15 28,12 42,14 54,7 64,4" />
              <circle cx="64" cy="4" r="2.4" fill="var(--foreground)" />
            </svg>
          </div>
          <span className="today-kpi-sub">
            {insights
              ? insights.upcoming_renewals_30d.total_annual_premium > 0
                ? `年缴保费 ¥${(insights.upcoming_renewals_30d.total_annual_premium / 10000).toFixed(1)} 万`
                : '未来 30 天内无到期周年'
              : '读取中…'}
          </span>
        </button>

        <button type="button" className="today-kpi-card" onClick={() => {
          if (!readOnly) onQueryScreening({ min_premium: 100000 });
        }}>
          <span className="today-kpi-label">重点客户触达</span>
          <div className="today-kpi-mid">
            <strong className="today-kpi-val">
              {recentWork?.week?.contacted ?? 0}
              <span className="today-kpi-unit">位</span>
            </strong>
            <svg className="today-kpi-spark" viewBox="0 0 68 22" aria-hidden="true">
              <polyline fill="none" stroke="var(--muted-foreground)" strokeWidth="1.4" strokeOpacity="0.65" points="2,16 14,17 28,11 40,13 52,8 64,6" />
              <circle cx="64" cy="6" r="2.4" fill={insights && insights.vip_uncontacted_30d > 0 ? 'var(--warning)' : 'var(--foreground)'} />
            </svg>
          </div>
          <span className="today-kpi-sub" data-tone={insights && insights.vip_uncontacted_30d > 0 ? 'warn' : undefined}>
            {insights
              ? insights.vip_uncontacted_30d > 0
                ? `${insights.vip_uncontacted_30d} 位重点超 30 天未联络`
                : '重点客户均已保持联络'
              : recentWork?.week ? `近 7 天外呼 ${recentWork.week.calls} 通` : '统计中…'}
          </span>
        </button>

        {/* Layer 2: Today Week-at-a-Glance (Directional Motion Slide + Staggered Pills + Summary Footer) */}
        <section className="today-card today-col-12" aria-labelledby="today-agenda-title">
          <CardHead
            id="today-agenda-title"
            title="本周日程"
            extra={
              <div className="ac-week-range-nav" role="group" aria-label="切换周次">
                <button
                  type="button"
                  className="ac-cal-nav-btn"
                  aria-label="上一周"
                  onClick={() => setHomeWeekState((s) => ({ offset: s.offset - 1, dir: -1 }))}
                >
                  <ChevronLeft size={13} strokeWidth={2} />
                </button>
                <span className="ac-week-range-label ac-slide-title tnum">
                  <motion.span
                    key={homeWeekBegin}
                    initial={homeWeekState.dir ? { opacity: 0, y: homeWeekState.dir * 7 } : false}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                  >
                    {dayLabel(homeWeekBegin, shortDate)} – {dayLabel(offset(homeWeekBegin, 6), shortDate)}
                  </motion.span>
                </span>
                <button
                  type="button"
                  className="ac-cal-nav-btn"
                  aria-label="下一周"
                  onClick={() => setHomeWeekState((s) => ({ offset: s.offset + 1, dir: 1 }))}
                >
                  <ChevronRight size={13} strokeWidth={2} />
                </button>
                {homeWeekState.offset !== 0 && (
                  <button
                    type="button"
                    className="today-card-link"
                    onClick={() => setHomeWeekState((s) => ({ offset: 0, dir: s.offset > 0 ? -1 : 1 }))}
                  >
                    回到本周
                  </button>
                )}
              </div>
            }
            action={
              <button type="button" className="today-card-link" onClick={() => openCalendar(key)}>
                完整日历<ChevronRight size={14} aria-hidden="true" />
              </button>
            }
          />
          <div className="today-card-body">
            <div className="ac-week-dow-row" aria-hidden="true">
              {weekdays.map((d) => <div key={d} className="ac-week-dow">周{d}</div>)}
            </div>
            <motion.div
              key={homeWeekBegin}
              className="ac-week-grid"
              initial={homeWeekState.dir ? { opacity: 0, x: homeWeekState.dir * 16 } : false}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            >
              {homeWeekDays.map((day) => {
                const dayEvents = events.filter((ev) => eventOverlaps(ev, day));
                const isToday = day === today;
                return (
                  <div key={day} className="ac-week-col" data-today={isToday || undefined}>
                    <div className="ac-week-day-head">
                      <span className="ac-week-day-num">{Number(day.slice(-2))}</span>
                      {isToday && <span className="ac-week-today-tag">今天</span>}
                    </div>
                    {dayEvents.slice(0, 3).map((ev, idx) => (
                      <motion.button
                        key={eventKey(ev)}
                        type="button"
                        className="ac-ev-pill"
                        data-cancelled={ev.status === 'cancelled' || undefined}
                        initial={{ opacity: 0, y: 5 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.2, delay: idx * 0.04, ease: [0.16, 1, 0.3, 1] }}
                        onClick={(trigger) => openDetail({ kind: 'event', event: ev }, trigger)}
                      >
                        <span className="ac-ev-pill-title">{ev.title}</span>
                        <span className="ac-ev-pill-time">{eventTime(ev)}</span>
                      </motion.button>
                    ))}
                    {dayEvents.length > 3 && (
                      <button type="button" className="ac-week-more" onClick={() => openCalendar(day)}>
                        +{dayEvents.length - 3} 项…
                      </button>
                    )}
                  </div>
                );
              })}
            </motion.div>
            <footer className="ac-week-summary-foot tnum">
              <span>
                {homeWeekState.offset === 0 ? '本周' : '该周'}共 <strong>{homeWeekDays.reduce((sum, d) => sum + events.filter((ev) => eventOverlaps(ev, d)).length, 0)}</strong> 项安排
              </span>
              <span>点击日程查看详情或改期</span>
            </footer>
          </div>
        </section>

        {/* Layer 3A: Followups (6 cols) + Care Moments (6 cols) */}
        <section className="today-card today-col-6" aria-labelledby="today-followup-title">
          <CardHead id="today-followup-title" title="优先待跟进"
            action={<button className="today-card-link" onClick={() => onView({ view: 'tasks' })}>全部待办<ChevronRight size={14} aria-hidden="true" /></button>} />
          <div className="today-card-body">
            {due.length > 0 && <p className="today-meta today-body-pad">{groups.今天.length} 项今天到期{groups.逾期.length > 0 && ' · ' + groups.逾期.length + ' 项逾期'}</p>}
            {!due.length && homeTasks.length > 0 && <p className="today-meta today-body-pad">下次跟进</p>}
            {homeTasks.length > 0 && <ul className="today-rows">{homeTasks.map(taskRow)}</ul>}
            {tasksReady && !pending.length && <p className="today-empty today-body-pad">暂无待跟进事项。</p>}
            {tasksReady && pending.length > 0 && !homeTasks.length && <p className="today-empty today-body-pad">暂无已定日期的跟进，可在全部待办查看。</p>}
          </div>
        </section>

        {/* Layer 3: Care Moments (6 cols) + Customer Pipeline Funnel (6 cols) */}
        <section className="today-card today-col-6" aria-labelledby="today-care-title">
          <CardHead
            id="today-care-title"
            title="即将到来 · 生日与续期周年"
            action={
              <div className="today-mini-seg" role="tablist" aria-label="筛选关怀类型">
                {([
                  ['all', '全部'],
                  ['birthday', '生日'],
                  ['policy_anniversary', '续期周年'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={careFilter === id}
                    onClick={() => setCareFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            }
          />
          <div className="today-card-body">
            {(() => {
              const allMoments = insights?.care_moments ?? [];
              const visible = careFilter === 'all' ? allMoments : allMoments.filter((m) => m.kind === careFilter);
              if (!insights) return <p className="today-empty today-body-pad">正在读取未来 30 天生日与保单周年…</p>;
              if (visible.length === 0) return <p className="today-empty today-body-pad">未来 30 天暂无此类生日或保单周年提醒。</p>;
              return (
                <ul className="today-rows">
                  {visible.slice(0, 5).map((m, idx) => {
                    const whenText = m.days_until === 0
                      ? (m.kind === 'birthday' ? '今天生日' : '今天周年')
                      : `${m.days_until} 天后${m.kind === 'birthday' ? '生日' : '周年'}`;
                    const actionLabel = m.kind === 'birthday' ? '记祝福' : '约检视';
                    const promptText = m.kind === 'birthday'
                      ? `帮我记 ${m.date} 上午 9 点提醒给${m.customer_name}发生日祝福，顺便问候近期保障情况`
                      : `帮我记 ${m.date} 前提醒联系${m.customer_name}确认保单周年续期并预约保单检视（${m.detail}）`;
                    return (
                      <li key={`${m.kind}-${m.customer_id}-${idx}`} className="today-care-row">
                        <button
                          type="button"
                          className="today-result-row"
                          disabled={readOnly}
                          onClick={() => onCustomer(m.customer_id)}
                        >
                          <span>
                            <strong>{m.customer_name}</strong>
                            <small>{m.detail}</small>
                          </span>
                          <span
                            className="today-tag"
                            data-tone={m.days_until <= 5 ? 'amber' : m.kind === 'birthday' ? 'info' : undefined}
                          >
                            {whenText}
                          </span>
                        </button>
                        {!readOnly && (
                          <button
                            type="button"
                            className="today-row-act"
                            onClick={() => sendToAgent(promptText)}
                          >
                            {actionLabel}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              );
            })()}
          </div>
        </section>

        <section className="today-card today-col-6" aria-labelledby="today-funnel-title">
          <CardHead
            id="today-funnel-title"
            title="客户跟进漏斗 · 关系分层"
            action={
              <button
                type="button"
                className="today-card-link"
                disabled={readOnly}
                onClick={() => onQueryScreening({})}
              >
                客户工作台<ChevronRight size={14} aria-hidden="true" />
              </button>
            }
          />
          <div className="today-card-body">
            {!insights ? (
              <p className="today-empty today-body-pad">正在汇总客户分层…</p>
            ) : (
              <div className="today-funnel-body">
                {(() => {
                  const maxCount = Math.max(1, ...insights.funnel.map((f) => f.count));
                  const opacities = [0.92, 0.78, 0.62, 0.46, 0.34];
                  return insights.funnel.map((bucket, idx) => {
                    const pct = bucket.count > 0 ? Math.max(6, Math.round((bucket.count / maxCount) * 100)) : 0;
                    const filters: TodayScreeningFilters =
                      bucket.key === 'never_called' ? { call_filter: 'never_called' }
                        : bucket.key === 'dormant_30d' ? { call_filter: 'exclude_7d' }
                          : {};
                    return (
                      <button
                        key={bucket.key}
                        type="button"
                        className="today-funnel-row"
                        disabled={readOnly}
                        onClick={() => onQueryScreening(filters)}
                      >
                        <span className="today-funnel-name">{bucket.label}</span>
                        <span className="today-funnel-track" aria-hidden="true">
                          <span
                            className="today-funnel-fill"
                            style={{ width: `${pct}%`, opacity: opacities[idx] ?? 0.45 }}
                          />
                        </span>
                        <span className="today-funnel-count">{bucket.count} 位</span>
                      </button>
                    );
                  });
                })()}
              </div>
            )}
          </div>
        </section>

        {/* Layer 4: Memos (6 cols) + Recent Work (6 cols) */}
        <section className="today-card today-col-6" aria-labelledby="today-notes-title">
          <CardHead id="today-notes-title" title="工作备忘"
            action={notes.length > 2 && <button className="today-card-link" aria-expanded={allNotes} onClick={() => setAllNotes(value => !value)}>
              {allNotes ? '收起备忘' : '全部备忘'}<ChevronRight size={14} aria-hidden="true" /></button>} />
          <div className="today-card-body">
            {notes.length > 0 && <ul className="today-rows">{(allNotes ? notes : notes.slice(0, 2)).map(note => <li key={note.source + note.id}>
              <button className="today-result-row today-note-row" onClick={trigger => openDetail({ kind: 'note', id: note.id, source: note.source }, trigger)}>
                <span><strong>{note.title}</strong><small>{note.body}</small></span>
                <span className="today-tag">{note.source === 'apple' ? 'iCloud' : 'CRM'}</span>
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            </li>)}</ul>}
            {freshness.appleNotes.state === 'live' && freshness.memos.state === 'live' && !notes.length && <p className="today-empty today-body-pad">暂无工作备忘。</p>}
          </div>
        </section>

        <RecentWorkPanel report={recentWork} status={null}
          active={active} offline={readOnly || !navigator.onLine} onCustomer={onCustomer} onCampaign={onCampaign} onScreening={onScreening} />
      </div>
    )}
    {view === 'tasks' && <section className="today-card today-full-view" aria-label="待办列表">
      <Segmented label="筛选待办" value={filter} options={todayTaskFilters.map(value => ({ value, label: value }))}
        onChange={value => onViewChange({ view: 'tasks', filter: value })} />
      {taskSources}
      {filtered.length > 0 && <ul className="today-rows">{filtered.map(taskRow)}</ul>}
      {tasksReady && filtered.length === 0 && <p className="today-empty">暂无此类待办。</p>}
    </section>}
    {view === 'calendar' && (() => {
      const scheduledSet = new Set(days.filter((d) => events.some((ev) => eventOverlaps(ev, d))));
      const anchorEvents = events.filter((ev) => eventOverlaps(ev, anchor));
      const anchorMonthPrefix = anchor.slice(0, 7);
      const monthEventTotal = days
        .filter((d) => d.startsWith(anchorMonthPrefix))
        .reduce((sum, d) => sum + events.filter((ev) => eventOverlaps(ev, d)).length, 0);
      return (
        <section className="ac-full-cal" aria-label="工作日历">
          <aside className="ac-full-cal-rail" aria-label="迷你月历导航">
            <MiniMonthCalendar
              selected={anchor}
              today={today}
              scheduledDays={scheduledSet}
              onSelect={(d) => setAnchor(d, 0)}
            />
          </aside>

          <div className="ac-full-cal-main">
            <div className="ac-full-cal-bar">
              <div className="today-head-actions">
                <button type="button" className="crm-control" onClick={() => setAnchor(today, 0)}>今天</button>
                <button
                  type="button"
                  className="ac-cal-nav-btn"
                  aria-label="上个日期范围"
                  onClick={() => setAnchor(mode === '月' ? monthStart(anchor, -1) : offset(anchor, mode === '周' ? -7 : -1), -1)}
                >
                  <ChevronLeft size={14} strokeWidth={2} aria-hidden="true" />
                </button>
                <DatePickerPopover value={anchor} ariaLabel="查看日期" onChange={(d) => setAnchor(d, 0)} />
                <button
                  type="button"
                  className="ac-cal-nav-btn"
                  aria-label="下个日期范围"
                  onClick={() => setAnchor(mode === '月' ? monthStart(anchor, 1) : offset(anchor, mode === '周' ? 7 : 1), 1)}
                >
                  <ChevronRight size={14} strokeWidth={2} aria-hidden="true" />
                </button>
              </div>
              <div className="today-head-actions">
                <Segmented
                  label="日历视图"
                  value={mode}
                  options={(['日', '周', '月'] as const).map((value) => ({ value, label: value }))}
                  onChange={(value) => {
                    setCalDir(0);
                    onViewChange({ view: 'calendar', date: anchor, mode: value });
                  }}
                />
                <button type="button" className="crm-control crm-control--ghost" disabled={readOnly} onClick={() => onCampaign()}>
                  活动记录
                </button>
              </div>
            </div>

            {mode === '周' && (
              <>
                <div className="ac-week-dow-row" aria-hidden="true">
                  {weekdays.map((d) => <div key={d} className="ac-week-dow">周{d}</div>)}
                </div>
                <motion.div
                  key={begin}
                  className="ac-week-grid"
                  initial={calDir ? { opacity: 0, x: calDir * 16 } : false}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                >
                  {days.map((day) => {
                    const dayEvents = events.filter((ev) => eventOverlaps(ev, day));
                    return (
                      <div key={day} className="ac-week-col" data-today={day === today || undefined}>
                        <div className="ac-week-day-head">
                          <button
                            type="button"
                            className="ac-cal-day"
                            data-today={day === today || undefined}
                            data-selected={day === anchor || undefined}
                            onClick={() => setAnchor(day, 0)}
                          >
                            {day === anchor && <motion.span layoutId="full-week-day-glide" className="ac-cal-day-pill" transition={{ type: 'spring', stiffness: 460, damping: 36 }} />}
                            <span className="ac-cal-day-txt">{Number(day.slice(-2))}</span>
                          </button>
                          {day === today && <span className="ac-week-today-tag">今天</span>}
                        </div>
                        {dayEvents.map((ev, idx) => (
                          <motion.button
                            key={eventKey(ev)}
                            type="button"
                            className="ac-ev-pill"
                            data-cancelled={ev.status === 'cancelled' || undefined}
                            initial={{ opacity: 0, y: 5 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ duration: 0.2, delay: idx * 0.035, ease: [0.16, 1, 0.3, 1] }}
                            onClick={(trigger) => openDetail({ kind: 'event', event: ev }, trigger)}
                          >
                            <span className="ac-ev-pill-title">{ev.title}</span>
                            <span className="ac-ev-pill-time">{eventTime(ev)}</span>
                          </motion.button>
                        ))}
                      </div>
                    );
                  })}
                </motion.div>
              </>
            )}

            {mode === '月' && (
              <>
                <div className="ac-sub-month-layout">
                  <div className="ac-sub-tiles-wrap">
                    <div className="ac-mini-dow-row" aria-hidden="true">
                      {weekdays.map((d) => <div key={d} className="ac-cal-dow">周{d}</div>)}
                    </div>
                    <motion.div
                      key={anchorMonthPrefix}
                      className="ac-sub-tiles"
                      initial={calDir ? { opacity: 0, x: calDir * 16 } : false}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                    >
                      {days.map((day) => {
                        const dayEvents = events.filter((ev) => eventOverlaps(ev, day));
                        const isSelected = day === anchor;
                        const isOutside = !day.startsWith(anchorMonthPrefix);
                        return (
                          <button
                            key={day}
                            type="button"
                            className="ac-sub-tile"
                            data-today={day === today || undefined}
                            data-outside={isOutside || undefined}
                            onClick={() => setAnchor(day, 0)}
                          >
                            {isSelected && (
                              <motion.span
                                layoutId="full-cal-tile-glide"
                                className="ac-sub-tile-glide"
                                transition={{ type: 'spring', stiffness: 460, damping: 36, mass: 0.7 }}
                              />
                            )}
                            <div className="ac-sub-tile-top">
                              <span className="ac-sub-tile-num">{Number(day.slice(-2))}</span>
                              {dayEvents.length > 0 && (
                                <span className="ac-sub-tile-dots" aria-hidden="true">
                                  {dayEvents.slice(0, 3).map((ev) => (
                                    <i key={eventKey(ev)} className="ac-sub-tile-dot" />
                                  ))}
                                </span>
                              )}
                            </div>
                            {dayEvents.length > 0 && (
                              <span className="ac-sub-tile-chip">
                                {dayEvents[0].title}{dayEvents.length > 1 ? ` +${dayEvents.length - 1}` : ''}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </motion.div>
                  </div>

                  {/* CalendarWidget Animated Agenda Panel */}
                  <div className="ac-cw-panel">
                    <div className="ac-cw-head">
                      <span className="ac-cw-date tnum">{dayLabel(anchor, fullDate)}</span>
                      <span className="ac-cw-count">{anchorEvents.length ? `${anchorEvents.length} 项安排` : '暂无安排'}</span>
                    </div>
                    <div key={anchor} className="ac-cw-list">
                      {anchorEvents.length === 0 ? (
                        <p className="ac-cw-empty">当天暂无已约日程，点击左侧带圆点日期查看。</p>
                      ) : (
                        anchorEvents.map((ev, idx) => (
                          <motion.button
                            key={eventKey(ev)}
                            type="button"
                            className="ac-cw-item"
                            initial={{ opacity: 0, y: 7 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ duration: 0.22, delay: idx * 0.04, ease: [0.16, 1, 0.3, 1] }}
                            onClick={(trigger) => openDetail({ kind: 'event', event: ev }, trigger)}
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              <span className="ac-cw-item-bar" aria-hidden="true" />
                              <div className="min-w-0">
                                <div className="truncate text-[13px] font-[440] text-[color:var(--foreground)]">{ev.title}</div>
                                <div className="tnum text-[11.5px] text-[color:var(--muted-foreground)]">
                                  {eventTime(ev)}{ev.location ? ` · ${ev.location}` : ''}
                                </div>
                              </div>
                            </div>
                            <ChevronRight size={14} className="shrink-0 text-[color:var(--muted-foreground)]" aria-hidden="true" />
                          </motion.button>
                        ))
                      )}
                    </div>
                  </div>
                </div>
                <footer className="ac-week-summary-foot tnum">
                  <span>本月共 <strong>{monthEventTotal}</strong> 项日程</span>
                  <span>点击日期瓷砖即时联动右侧安排</span>
                </footer>
              </>
            )}

            {mode === '日' && <div className="today-body-pad">{agenda}</div>}
          </div>
        </section>
      );
    })()}
    {visibleDetail && <TodayDetail title={visibleDetail.title} onClose={onBack} trigger={origin?.trigger ?? null}
      pointer={origin?.pointer ?? false}>{visibleDetail.body}</TodayDetail>}
  </div>;
}
