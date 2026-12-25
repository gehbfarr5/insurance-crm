import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { conflictsWithPreference } from '@insurance-crm/shared';
import type {
  CalendarEntry, TodayInsights, TodayResult, TodayScreeningFilters,
} from '@insurance-crm/shared';
import { req } from '../api.js';
import { useTodayData, useWeekPreview, type PartFreshness } from '../lib/useTodayData.js';
import {
  clock, dayKey, dayLabel, dayOffset as offset, defaultAgenda, eventDay, eventKey, eventOverlaps, eventTime,
} from '../lib/today-date.js';

import { TaskWorkspace } from './TaskWorkspace.js';
import { workNotes } from '../lib/note-workflow.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { changeCrmTask } from '../lib/task-actions.js';
import { workTasks, taskLock, plannedTime, taskDifference, taskPriorities, type TaskRow } from '../lib/task-workflow.js';
import { type TodayDetail as Detail, type TodayLocation } from '../lib/workspace-navigation.js';
import { TaskSchedule, TaskSource } from './TaskSchedule.js';
import { Segmented } from './Motion.js';
import { ChannelConflict } from './TaskSchedule.js';
import { WorkCalendar } from './WorkCalendar.js';
import { TaskCheck } from './TaskCheck.js';
import { RecentWorkPanel } from './RecentWorkPanel.js';

import { TodayDetail } from './TodayDetail.js';
import type { CareRecipient } from '../lib/useTodayQuery.js';
import { pendingReminderDrafts } from '../lib/intake-session.js';
import type { IntakeStart } from './IntakePanel.js';
import './today-workspace.css';

const NotesWorkspace = lazy(async () => ({ default: (await import('./NotesWorkspace.js')).NotesWorkspace }));
const NoteOriginal = lazy(async () => ({ default: (await import('./NotesWorkspace.js')).NoteOriginal }));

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
      <h2 id={id} tabIndex={-1}>{title}</h2>
      {extra}
    </div>
    {action}
  </header>;
}

export function TodayPage({
  location, onView, onViewChange, onIntake, onCampaign, onScreening, onCustomer, onSource,
  onQueryScreening, onAgent, onWechatInbox, revision, readOnly = false, active, onBack, onSaved,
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
  onAgent: (text:string, person:CareRecipient)=>void;
  onWechatInbox?: () => void;
  revision: number;
  readOnly?: boolean;
  active: boolean;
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
  const begin = view !== 'calendar' ? weekStart(today) : mode === '月' ? weekStart(monthStart(key, 0)) : mode === '周' ? weekStart(key) : key;
  const num = view !== 'calendar' ? 21 : mode === '月' ? 42 : mode === '周' ? 7 : 1;
  const end = offset(begin, num);
  const days = Array.from({ length: num }, (_, i) => offset(begin, i));
  const calendarCustomer = view === 'calendar' ? location.customerId : undefined;
  const setAnchor = (date: string, dir = 0) => {
    setCalDir(dir);
    onViewChange({ view: 'calendar', date, mode, customerId:calendarCustomer });
  };
  const openDay = (date: string) => onView({ view: 'calendar', date, mode: '日' });
  const filter = view === 'tasks' ? location.filter ?? '未完成' : '未完成';

  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [pendingReminder,setPendingReminder]=useState(()=>pendingReminderDrafts());
  useEffect(()=>{
    const reload=()=>setPendingReminder(()=>pendingReminderDrafts());
    window.addEventListener('crm:intake-draft-changed',reload);
    return ()=>window.removeEventListener('crm:intake-draft-changed',reload);
  },[]);
  const [careFilter, setCareFilter] = useState<'all' | 'birthday' | 'policy_anniversary'>('all');
  const [careLimit,setCareLimit] = useState(5);
  const [insightsError,setInsightsError] = useState(false);
  const [insightsTick,retryInsights] = useState(0);
  const [insights, setInsights] = useState<TodayInsights | null>(null);
  const [wechatPendingCount, setWechatPendingCount] = useState(0);

  useEffect(() => {
    if (view !== 'home' || !active || readOnly) return;
    let alive = true;
    req<{ pending_opportunity_count?: number }>('api/v1/wechat/status')
      .then((res) => { if (alive) setWechatPendingCount(res.pending_opportunity_count ?? 0); })
      .catch(() => { if (alive) setWechatPendingCount(0); });
    return () => { alive = false; };
  }, [active, readOnly, revision, view]);

  const detailOrigin = useRef<{ detail: Detail; trigger: HTMLElement; pointer: boolean } | null>(null);
  const afterClose = useRef<IntakeStart | null>(null);

  useEffect(() => {
    if (view !== 'home' || !active || readOnly) return;
    let alive = true;
    const load = () => retryInsights(t => t+1);
    window.addEventListener('online',load);
    setInsightsError(false);
    req<TodayInsights>('api/v1/today/insights')
      .then((res) => { if (alive) setInsights(res); })
      .catch(() => { if (alive) { setInsights(null); setInsightsError(true); } });
    return () => { alive = false; window.removeEventListener('online',load); };
  }, [active, readOnly, revision, insightsTick, today, view]);

  const { source, liveSource, serverTasks, memos, appleNotes, recentWork, campaigns, errors, freshness, refreshing, refresh } =
    useTodayData({ begin, end, revision, readOnly, active });
  useEffect(() => {
    if (active) onSource(liveSource);
  }, [active, liveSource, onSource]);
  useLayoutEffect(() => {
    if (detailOrigin.current?.detail === detail && detailOrigin.current) detailOrigin.current.pointer = false;
    // A direct result from the assistant or search returns to another workspace.
    // The hidden TodayPage keeps its last detail, but its dialog is already gone.
    if (readOnly) afterClose.current = null;
    if ((!active || !detail) && afterClose.current) {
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

  const tasks = workTasks(serverTasks,source?.reminders.items ?? []);
  tasks.sort((a, b) => Number(a.done) - Number(b.done) || dueTime(a.due) - dueTime(b.due) ||
    a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id));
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
  const otherWeek = homeWeekBegin < begin || offset(homeWeekBegin, 7) > end;
  const preview = useWeekPreview(view === 'home' && otherWeek ? homeWeekBegin : null, revision, active && !readOnly);
  const weekEvents = otherWeek ? (preview.calendar?.items ?? []) : events;
  const weekReady = otherWeek ? preview.calendar?.status === 'ready' : freshness.calendar.state === 'live';
  const weekLoading = otherWeek ? !readOnly && !preview.calendar : freshness.calendar.state === 'loading';
  const weekTotal = new Set(weekEvents.filter(ev => ev.status !== 'cancelled' &&
    homeWeekDays.some(day => eventOverlaps(ev,day))).map(eventKey)).size;
  const todayEvents = events.filter(e => e.status !== 'cancelled' && eventOverlaps(e,today));
  const todayKnown = freshness.calendar.state === 'live';
  const insightUnavailable = insightsError || readOnly;
  const insightRetry = <p className="today-meta today-body-pad" role="status">
    {readOnly ? '离线，客户统计暂不可用。' : '暂未读到客户统计。'}
    {!readOnly && <button type="button" className="today-card-link" onClick={() => retryInsights(n => n + 1)}>重新读取</button>}
  </p>;
  const useDefaultAgenda = view === 'home' && !homeDay;
  const summary = useDefaultAgenda ? defaultAgenda(events.filter(ev => eventDay(ev) < offset(today,14)), now) : undefined;
  const selectedEvents = summary ? summary.todayEvents : events.filter(event => eventOverlaps(event, key));
  const nextEvent = summary?.next;
  const notes = workNotes(memos, appleNotes);

  function locked(task:TaskRow) {
    return taskLock(task,!readOnly && freshness.tasks.state==='live',!readOnly && freshness.reminders.state==='live');
  }

  function nativeTask(task: TaskRow, status: 'done' | 'open', dueDate?: string | null) {
    if (!task.native || locked(task)) return;
    startIntake({
      provider:'manual',
      reminderAction:{original:task.native,owner:task.owner},
      text: (status==='done'?'完成':task.done?'恢复':'改期')+' iCloud 原提醒「'+task.title+'」'+
        (task.crm?'，读回后更新同一条 CRM 待办。':''),
      item: {
        // Preview reads the original title and notes. Send only the intended change.
        destination:'icloud_reminder', operation:'update', target_id:task.native.id,
        ...(dueDate!==undefined?{due_at:dueDate}:{status}),
        ...(task.person ? {customer_id:task.person} : {}),
      },
    });
  }

  async function changeCrm(task: TaskRow, change: Parameters<typeof changeCrmTask>[2]) {
    if (locked(task) || !task.crm || task.native || lock.current) return;
    lock.current=true;
    setBusy(true);
    setSaveError('');
    try {
      await changeCrmTask(task.crm,task.owner!,change,()=>{refresh();onSaved?.()});
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
      refresh();
    } finally {lock.current=false;setBusy(false)}
  }

  function toggleTask(task:TaskRow) {
    const status=task.done?'open':'done';
    if(task.native) return nativeTask(task,status);
    const trigger=document.activeElement;
    if(trigger?.matches('.crm-task-check')) {
      const area=trigger.closest('.task-workspace, .today-rows');
      const buttons=Array.from(area?.querySelectorAll<HTMLButtonElement>('.today-task-row .today-result-row')??[]);
      const index=buttons.findIndex(b=>b.parentElement===trigger.parentElement);
      // Focus the adjacent task's details, never its destructive action.
      const neighbor=buttons[index+1]??buttons[index-1]??area?.querySelector<HTMLButtonElement>('.task-actions button');
      neighbor?.focus({preventScroll:true});
      neighbor?.scrollIntoView({block:'nearest',inline:'nearest'});
    }
    void changeCrm(task,{status});
  }

  const eventRow = (event: CalendarEntry, dated = false) => <li key={eventKey(event)}>
    <button className="today-result-row today-agenda-row" onClick={trigger => openDetail({ kind: 'event', event }, trigger)}>
      <time dateTime={event.start}>{eventTime(event)}</time>
      <span><strong>{event.title || '未命名日程'}</strong><small>{[dated && dayLabel(eventDay(event), fullDate), event.status === 'cancelled' && '已取消',
        event.location].filter(Boolean).join(' · ')}</small></span>
      <ChevronRight size={16} absoluteStrokeWidth aria-hidden="true" />
    </button>
  </li>;

  function taskRow(task: TaskRow) {
    const due = dueDay(task.due);
    const group = taskGroup(due, task.done, today);
    const reason=locked(task) || (pendingReminder(task.native)?'原写入待核对，点开继续':'');
    const difference=taskDifference(task);
    const priority=task.crm && taskPriorities[task.crm.priority];
    const sourceLabel=task.native || task.crm?.icloud_reminder_id ? 'iCloud 提醒事项' : 'CRM 待办';
    const label=[task.title,task.owner,priority,plannedTime(task.due),difference].filter(Boolean).join(' · ');
    return <li className="today-task-row" key={task.id}>
      <TaskCheck done={task.done} disabled={busy} locked={reason}
        label={label} native={!!task.native} onToggle={()=>toggleTask(task)}/>
      <button className="today-result-row" onClick={trigger=>openDetail({kind:'task',id:task.id},trigger)}>
        <span>
          <strong>{task.title}</strong>
          {task.owner && <small className="task-owner">{task.owner} · <b data-priority={task.crm?.priority}>{priority}</b></small>}
          <small>{plannedTime(task.due)} · {sourceLabel}</small>
          {task.crm && !task.done && conflictsWithPreference(task.crm,task.crm.phone_restriction) &&
            <small className="task-lock-reason">需改跟进方式 · {task.crm.phone_restriction}</small>}
          {reason && <small className="task-lock-reason">{reason}</small>}
          {difference && <small className="task-lock-reason">{difference}</small>}
          {!difference && !reason && task.crm?.sync_state==='conflict' && <small className="task-lock-reason">其他字段仍需核对</small>}
        </span>
        <span className="today-tag" data-tone={group==='逾期'?'amber':undefined}>{group}</span>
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
  const saveFailure = saveError && <p role="alert" className="today-error">待办需核对 · {saveError}</p>;

  function detailContent(selection: Detail): { title: string; body: ReactNode } {
    if (selection.kind === 'event') {
      const event = events.find(item => eventKey(item) === eventKey(selection.event)) ?? selection.event;
      const binding = campaigns.find(c => c.event_binding?.calendar_id === event.calendar_id &&
        c.event_binding?.event_uid === event.uid && (c.event_binding?.recurrence_id ?? '') === (event.recurrence_id ?? ''));
      return { title: event.title || '未命名日程', body: <>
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
      const task = tasks.find(item=>item.id===selection.id || (item.crm && selection.id==='crm:'+item.crm.id));
      if (task) {
        const {crm,native}=task;
        const reason=locked(task);
        const sourceLabel=native || crm?.icloud_reminder_id?'iCloud 提醒事项':'CRM 待办';
        const pending=pendingReminder(native);
        const difference=taskDifference(task);
        return { title:task.title, body:<>
          {crm && <p className="task-detail-owner">{task.owner} · <b data-priority={crm.priority}>{taskPriorities[crm.priority]}</b></p>}
          <p>计划 {plannedTime(task.due,true)}</p>
          <p className="today-meta">{sourceLabel} · {taskGroup(dueDay(task.due),task.done,today)}
            {crm && ' · 创建 '+beijingTime(crm.created_at)}
            {crm?.completed_at && ' · CRM 完成 '+beijingTime(crm.completed_at)}</p>
          {difference && <p className="workflow-warn">{difference}。{!pending && '如有中断的写入，请到「待核对」查看回执。'}</p>}
          {!difference && native && crm?.sync_state==='conflict' && <p className="workflow-warn">
            当前计划和完成状态一致，其他字段仍需核对。本次操作不会覆盖 CRM 标题和备注。
          </p>}
          {crm?.notes && <p className="today-detail-text">{crm.notes}</p>}
          {native?.notes && native.notes!==crm?.notes && <p className="today-detail-text">{native.notes}</p>}
          {crm && <ChannelConflict task={crm} busy={busy||readOnly||!!pending||!!reason} onChange={()=>void changeCrm(task,{wechat:true})}/>}
          {crm && <TaskSource key={crm.id} task={crm} disabled={readOnly}/>}
          {pending && !readOnly ? <p className="today-meta">这条提醒还有一笔写入待核对。打开原回执不会重复提交。</p>
            : reason ? <p className="today-meta">{reason}，暂不能完成、恢复或改期。
            {!readOnly && <button className="crm-link" disabled={refreshing} onClick={refresh}>重新核对</button>}
          </p> : <p className="today-meta">{native
              ? crm?'先预览 iCloud 原提醒，确认并读回后更新关联 CRM 待办的相应状态或时间。':'仅修改 iCloud 原提醒，确认前可预览。'
              :'仅修改这条 CRM 待办。'}</p>}
          {saveFailure}
          <div className="today-detail-actions">
            {task.person && <button className="crm-control" disabled={readOnly} onClick={()=>onCustomer(task.person!)}>原客户</button>}
            {pending && !readOnly && <button className="crm-control" disabled={busy} onClick={()=>startIntake({resume:pending})}>继续核对原写入</button>}
            {!pending && !reason && <button className="crm-control" disabled={busy} onClick={()=>toggleTask(task)}>
              {task.done ? (native?'预览恢复原提醒':'恢复为未完成') : (native?'预览完成原提醒':'标记完成')}
            </button>}
          </div>
          {!pending && !reason && !task.done && !(crm && conflictsWithPreference(crm,crm.phone_restriction) && !native) && <TaskSchedule key={task.id+':'+task.due+':'+crm?.version}
            task={crm ?? undefined} due={task.due} busy={busy} native={!!native} popover
            onSave={due=>native?nativeTask(task,'open',due):void changeCrm(task,{due_at:due})}/>}
        </> };
      }
    } else {
      const item = notes.find(note => note.id === selection.id && note.source === selection.source);
      return { title: selection.source === 'apple' ? 'iCloud 备忘录' : 'CRM 备忘', body:
        <Suspense fallback={<p role="status">正在读取备忘…</p>}>
          <NoteOriginal key={selection.source + selection.id + revision} source={selection.source} id={selection.id}
            preview={item} readOnly={readOnly} onCustomer={onCustomer} onIntake={startIntake}/>
        </Suspense> };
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
        <h1>{view === 'calendar' ? '工作日历' : view==='notes'?'工作备忘':'全部待办'}</h1>
      </div>
      {refreshControl}
    </header>}
    {view==='home' && <div className="v2-today-tools">
      <h1>今日</h1><span>{dayLabel(today,fullDate)}</span>
      <button type="button" className="crm-control" disabled={readOnly} onClick={()=>onIntake({})}>记一笔</button>{refreshControl}
    </div>}
    {errors['设备缓存'] && <p className="today-meta" role="status">设备缓存 · {errors['设备缓存']}</p>}
    {detail?.kind !== 'task' && saveFailure}
    {view === 'home' && !readOnly && wechatPendingCount > 0 && onWechatInbox && (
      <div
        role="status"
        className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--card-border)] bg-[var(--card)] px-3.5 py-2 text-[13px]"
      >
        <span>发现 <strong>{wechatPendingCount}</strong> 条微信群新活动待核对</span>
        <button type="button" className="today-card-link" onClick={onWechatInbox}>
          去核对<ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>
    )}
    {view === 'home' && (
      <div className="today-dash-grid">
        <button type="button" className="today-kpi-card" onClick={() => openDay(today)}>
          <span className="today-kpi-label">今日日程</span>
          <strong className="today-kpi-val">{todayKnown ? todayEvents.length : '—'}</strong>
          <span className="today-kpi-sub">
            {!todayKnown ? (freshness.calendar.state === 'loading' ? '正在读取日历' : '日历待更新')
              : summary?.todayEvents[0] ? '下一项 ' + eventTime(summary.todayEvents[0])
              : nextEvent ? '下一项 ' + dayLabel(eventDay(nextEvent),shortDate) : '今日无后续安排'}
          </span>
        </button>
        <button type="button" className="today-kpi-card" onClick={() => onView({ view:'tasks',filter:'未完成' })}>
          <span className="today-kpi-label">待跟进</span>
          <strong className="today-kpi-val">{pending.length || tasksReady ? pending.length : '—'}</strong>
          <span className="today-kpi-sub" data-tone={groups.逾期.length > 0 ? 'warn' : undefined}>
            {!tasksReady ? '部分来源待更新' : groups.逾期.length + ' 项逾期 · ' + groups.今天.length + ' 项今天到期'}
          </span>
        </button>
        <button type="button" className="today-kpi-card" onClick={() => {
          setCareFilter('policy_anniversary'); setCareLimit(5);
          const target = document.getElementById('today-care-title');
          target?.scrollIntoView({ block: 'center' });
          target?.focus({ preventScroll: true });
        }}>
          <span className="today-kpi-label">未来 30 天保单周年</span>
          <strong className="today-kpi-val">{insights?.upcoming_anniversaries_30d ?? '—'}</strong>
          <span className="today-kpi-sub">{insights ? '查看保单检视机会' : insightUnavailable ? '统计暂不可用' : '读取中…'}</span>
        </button>
        <button type="button" className="today-kpi-card" disabled={!insights || readOnly}
          onClick={() => onQueryScreening({view:'vip_dormant'},insights?.vip_selection_key)}>
          <span className="today-kpi-label">重点客户待回访</span>
          <strong className="today-kpi-val">{insights?.vip_uncontacted_30d ?? '—'}</strong>
          <span className="today-kpi-sub" data-tone={insights?.vip_uncontacted_30d ? 'warn' : undefined}>
            上次有效联系已满 30 天
          </span>
        </button>

        {/* Layer 2: Today Week-at-a-Glance (Directional Motion Slide + Staggered Pills + Summary Footer) */}
        <section className="today-card today-col-12" aria-labelledby="today-agenda-title">
          <CardHead
            id="today-agenda-title"
            title={homeWeekState.offset === 0 ? '本周日程' : '工作日程'}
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
              <button type="button" className="today-card-link" onClick={() => onView({view:'calendar',date:homeWeekState.offset ? homeWeekBegin : today, mode:'周'})}>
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
              {homeWeekDays.map((day, index) => {
                const dayEvents = weekEvents.filter((ev) => eventOverlaps(ev, day));
                const isToday = day === today;
                return (
                  <div key={day} className="ac-week-col" data-today={isToday || undefined}>
                    <button type="button" className="ac-week-day-head"
                      aria-label={'查看' + dayLabel(day, fullDate) + '日程'}
                      aria-current={isToday ? 'date' : undefined} onClick={() => openDay(day)}>
                      <span className="ac-week-day-num">{Number(day.slice(-2))}</span>
                      <span className="ac-week-day-name">周{weekdays[index]}</span>
                      {isToday && <span className="ac-week-today-tag">今天</span>}
                      <ChevronRight size={14} aria-hidden="true" />
                    </button>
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
                        <span className="ac-ev-pill-title">{ev.status === 'cancelled' && '已取消 · '}{ev.title || '未命名日程'}</span>
                        <span className="ac-ev-pill-time">{eventTime(ev)}</span>
                      </motion.button>
                    ))}
                    {dayEvents.length > 3 && (
                      <button type="button" className="ac-week-more" onClick={() => openDay(day)}>
                        +{dayEvents.length - 3} 项…
                      </button>
                    )}
                  </div>
                );
              })}
            </motion.div>
            <footer className="ac-week-summary-foot tnum">
              <span>
                {weekReady ? <>本周共 <strong>{weekTotal}</strong> 项安排</> : weekLoading ? '正在读取日历…' : '日历未完整读取，空档待核实'}
              </span>
              {!weekReady && !weekLoading && !readOnly
                ? <button type="button" className="today-card-link" onClick={otherWeek ? preview.retry : refresh}>重新读取</button>
                : <span>点击日程查看详情或改期</span>}
            </footer>
          </div>
        </section>

        {/* Layer 3A: Followups (6 cols) + Care Moments (6 cols) */}
        <section className="today-card today-col-6" aria-labelledby="today-followup-title">
          <CardHead id="today-followup-title" title="优先待跟进"
            action={<button className="today-card-link" onClick={() => onView({ view: 'tasks' })}>全部待办<ChevronRight size={14} aria-hidden="true" /></button>} />
          <div className="today-card-body">
            {!tasksReady && taskSources}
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
            title="即将到来 · 生日与保单周年"
            action={
              <Segmented label="筛选关怀类型" value={careFilter}
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'birthday', label: '生日' },
                  { value: 'policy_anniversary', label: '保单周年' },
                ] as const}
                onChange={value => { setCareFilter(value); setCareLimit(5); }} />
            }
          />
          <div className="today-card-body">
            {(() => {
              const allMoments = insights?.care_moments ?? [];
              const visible = careFilter === 'all' ? allMoments : allMoments.filter((m) => m.kind === careFilter);
              if (!insights && insightUnavailable) return insightRetry;
              if (!insights) return <p className="today-empty today-body-pad">正在读取未来 30 天生日与保单周年…</p>;
              if (visible.length === 0) return <p className="today-empty today-body-pad">未来 30 天暂无此类生日或保单周年提醒。</p>;
              return (
                <ul className="today-rows">
                  {visible.slice(0, careLimit).map((m, idx) => {
                    const whenText = m.days_until === 0
                      ? (m.kind === 'birthday' ? '今天生日' : '今天周年')
                      : `${m.days_until} 天后${m.kind === 'birthday' ? '生日' : '周年'}`;
                    const actionLabel = m.kind === 'birthday' ? '记祝福' : '约检视';
                    const recipientPhrase = m.kind === 'birthday'
                      ? `给${m.customer_name}发生日祝福` : `联系${m.customer_name}核实保单信息`;
                    const promptText = m.kind === 'birthday'
                      ? `帮我记 ${m.date} 上午 9 点提醒${recipientPhrase}，顺便问候近期保障情况`
                      : `帮我记 ${m.date} 前提醒${recipientPhrase}并预约保单检视（${m.detail}）`;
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
                            onClick={() => onAgent(promptText, { id: m.customer_id, name: m.customer_name, recipientPhrase })}
                          >
                            {actionLabel}
                          </button>
                        )}
                      </li>
                    );
                  })}
                  {visible.length > careLimit && <li className="today-body-pad">
                    <button type="button" className="today-card-link" onClick={() => setCareLimit(n => n+10)}>
                      查看更多 · 已展示 {careLimit} / {visible.length}
                    </button>
                  </li>}
                </ul>
              );
            })()}
          </div>
        </section>

        <section className="today-card today-col-6" aria-labelledby="today-funnel-title">
          <CardHead
            id="today-funnel-title"
            title="客户分组 · 可交叉"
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
            {!insights && insightUnavailable ? insightRetry : !insights ? (
              <p className="today-empty today-body-pad">正在汇总客户分层…</p>
            ) : (
              <div className="today-funnel-body">
                {(() => {
                  const maxCount = Math.max(1, ...insights.funnel.map((f) => f.count));
                  const opacities = [0.92, 0.78, 0.62, 0.46, 0.34];
                  return insights.funnel.map((bucket, idx) => {
                    const pct = bucket.count > 0 ? (bucket.count / maxCount) * 100 : 0;
                    return (
                      <button
                        key={bucket.key}
                        type="button"
                        className="today-funnel-row"
                        disabled={readOnly || !bucket.filters}
                        onClick={() => onQueryScreening(bucket.filters, bucket.selection_key)}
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
            action={<button className="today-card-link" onClick={() => onView({view:'notes'})}>
              全部备忘<ChevronRight size={14} aria-hidden="true" /></button>} />
          <div className="today-card-body">
            {sourceStatus(freshness.memos, 'CRM 工作备忘')}
            {sourceStatus(freshness.appleNotes, 'iCloud 备忘录')}
            {notes.length > 0 && <ul className="today-rows">{notes.slice(0, 2).map(note => <li key={note.source + note.id}>
              <button className="today-result-row today-note-row" onClick={trigger => openDetail({ kind: 'note', id: note.id, source: note.source }, trigger)}>
                <span><strong>{note.title}</strong><small>{note.body}</small></span>
                <span className="today-tag">{note.source === 'apple' ? 'iCloud' : 'CRM'}</span>
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            </li>)}</ul>}
            {freshness.appleNotes.state === 'live' && freshness.memos.state === 'live' && !notes.length && <p className="today-empty today-body-pad">暂无工作备忘。</p>}
          </div>
        </section>

        <RecentWorkPanel report={recentWork} status={sourceStatus(freshness.recentWork, '近期工作')}
          active={active} offline={readOnly || !navigator.onLine} onCustomer={onCustomer} onCampaign={onCampaign} onScreening={onScreening} />
      </div>
    )}
    {view === 'notes' && <Suspense fallback={<p role="status" className="today-meta">正在打开工作备忘…</p>}>
      <NotesWorkspace rows={notes} active={active} readOnly={readOnly} revision={revision}
        crmReady={freshness.memos.state === 'live'} appleReady={freshness.appleNotes.state === 'live'}
        crmStatus={sourceStatus(freshness.memos,'CRM 工作备忘')} appleStatus={sourceStatus(freshness.appleNotes,'iCloud 备忘录')}
        onIntake={startIntake} onCustomer={onCustomer}
        onOpen={(note,trigger) => openDetail({kind:'note',id:note.id,source:note.source},trigger)} />
    </Suspense>}
    {view === 'tasks' && <TaskWorkspace groups={groups} filter={filter} filtered={filtered} renderTask={taskRow}
      onFilter={value => onViewChange({view:'tasks', filter:value})} sources={taskSources} ready={tasksReady}
      readOnly={readOnly} onSave={() => {refresh();onSaved?.()}} onIntake={startIntake}
      onOpenTask={id=>onView({...location,detail:{kind:'task',id:'crm:'+id}})}/>}
    {view === 'calendar' && <WorkCalendar
      commitments={serverTasks} tasksLive={freshness.tasks.state==='live'}
      reminders={source?.reminders.items ?? []} remindersLive={freshness.reminders.state==='live'}
      customerId={calendarCustomer}
      onTask={(id,event)=>openDetail({kind:'task',id:'crm:'+id},event)}
      days={days} anchor={anchor} mode={mode} direction={calDir} events={events} readOnly={readOnly}
      live={freshness.calendar.state==='live'} status={sourceStatus(freshness.calendar,'iCloud 工作日历')}
      dayAgenda={agenda} select={setAnchor} onCampaign={()=>onCampaign()}
      onOpen={(event,trigger)=>openDetail({kind:'event',event},trigger)}
      onMode={(mode,date)=>{setCalDir(0);onViewChange({view:'calendar',date,mode,customerId:calendarCustomer})}}
    />}
    {visibleDetail && <TodayDetail title={visibleDetail.title} onClose={onBack} trigger={origin?.trigger ?? null}
      pointer={origin?.pointer ?? false}>{visibleDetail.body}</TodayDetail>}
  </div>;
}
