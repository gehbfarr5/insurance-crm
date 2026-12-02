import { useEffect, useRef, useState } from 'react';
import {
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ListChecks,
  NotebookPen,
  RefreshCw,
} from 'lucide-react';
import { LayoutGroup, motion, useReducedMotion } from 'motion/react';
import type { CalendarEntry, Followup, TodayAppleNote, TodayResult, WorkReminder } from '@insurance-crm/shared';
import { req } from '../api.js';
import { useTodayData } from '../lib/useTodayData.js';
import { TaskCheck } from './TaskCheck.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';
import { todayTaskFilters, type TodayLocation } from '../lib/workspace-navigation.js';
import { RecentWorkPanel } from './RecentWorkPanel.js';
import type { IntakeStart } from './IntakePanel.js';

const tz = 'Asia/Shanghai';
export const dayKey = (v: string | Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(v),
  );
function offset(key: string, days: number) {
  const d = new Date(key + 'T12:00:00+08:00');
  d.setUTCDate(d.getUTCDate() + days);
  return dayKey(d);
}
function monthStart(key: string, delta: number) {
  const d = new Date(key + 'T12:00:00+08:00');
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + delta);
  return dayKey(d);
}
function weekday(key: string) {
  return new Date(key + 'T12:00:00+08:00').getUTCDay();
}
function label(key: string, form: Intl.DateTimeFormatOptions) {
  return new Date(key + 'T12:00:00+08:00').toLocaleDateString('zh-CN', { timeZone: tz, ...form });
}
function clock(s: string) {
  return new Date(s).toLocaleTimeString('zh-CN', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
function eventOverlaps(e: CalendarEntry, key: string) {
  if (e.all_day && e.start.length === 10 && e.end.length === 10) return e.start <= key && key < e.end;
  const begin = Date.parse(key + 'T00:00:00+08:00');
  return Date.parse(e.start) < begin + 86400000 && Date.parse(e.end) > begin;
}
function dueDay(s: string | null) {
  return s ? (s.length === 10 ? s : dayKey(s)) : null;
}
function dueTime(s: string | null) {
  return s ? Date.parse(s.length === 10 ? s + 'T00:00:00+08:00' : s) : Number.MAX_SAFE_INTEGER;
}
function taskGroup(due: string | null, done: boolean, key: string) {
  return done ? '已完成' : !due ? '未定日期' : due < key ? '逾期' : due === key ? '今天' : '以后';
}
function err(e: unknown) {
  return e instanceof Error ? e.message : String(e);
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
export function TodayPage({
  location,
  onView,
  onViewChange,
  onIntake,
  onCampaign,
  onScreening,
  onCustomer,
  onSource,
  revision,
  readOnly = false,
  backLabel,
  onBack,
}: {
  location: TodayLocation;
  onView: (location: TodayLocation) => void;
  onViewChange: (location: TodayLocation) => void;
  onIntake: (s: IntakeStart) => void;
  onCampaign: (id?: string) => void;
  onScreening: (id:string,title:string) => void;
  onCustomer: (id: string) => void;
  onSource: (s: TodayResult | null) => void;
  revision: number;
  readOnly?: boolean;
  backLabel: string;
  onBack: () => void;
}) {
  const {view} = location;
  const today = dayKey(new Date());
  const anchor = view === 'calendar' ? location.date ?? today : today;
  const [preferredMode] = useState<'日' | '周'>(() =>
    window.matchMedia('(max-width: 760px)').matches ? '日' : '周',
  );
  const mode = (view === 'calendar' ? location.mode : undefined) ?? preferredMode;
  const homeDay = view === 'home' ? location.date ?? today : today;
  const setAnchor = (date: string) => onViewChange({view:'calendar',date,mode});
  const reduceMotion = useReducedMotion();
  const [saveError, setSaveError] = useState('');
  const filter = view === 'tasks' ? location.filter ?? '未完成' : '未完成';
  const [openTask, setOpenTask] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [nextDue, setNextDue] = useState('');
  const [openEvent, setOpenEvent] = useState<string | null>(null);
  const key = view === 'calendar' ? anchor : homeDay >= today && homeDay < offset(today, 7) ? homeDay : today;
  const begin =
    view !== 'calendar'
      ? today
      : mode === '月'
        ? offset(monthStart(key, 0), -((weekday(monthStart(key, 0)) + 6) % 7))
        : mode === '周'
          ? offset(key, -((weekday(key) + 6) % 7))
          : key;
  const num = view !== 'calendar' ? 14 : mode === '月' ? 42 : mode === '周' ? 7 : 1;
  const end = offset(begin, num);
  const { source, liveSource, serverTasks, memos, appleNotes, recentWork, campaigns, errors, freshness, refreshing, refresh } =
    useTodayData({
      begin,
      end,
      revision,
      readOnly,
    });
  useEffect(() => {
    onSource(liveSource);
  }, [liveSource, onSource]);
  useEffect(() => {
    setOpenEvent(null);
  }, [view, key, mode]);
  useEffect(() => {
    setOpenTask(null);
  }, [view]);
  const events = source?.calendar.items ?? [];
  const original = source?.reminders.items ?? [];
  const nativeIds = new Set(original.map((t) => t.id));
  const linkedIds = new Set(original.flatMap((t) => (t.followup_id ? [t.followup_id] : [])));
  const tasks: TaskRow[] = [
    ...original.map((t) => ({
      id: 'apple:' + t.id,
      title: t.title,
      due: t.due_at,
      done: t.completed,
      person: t.customer_id,
      native: t,
    })),
    ...serverTasks
      .filter(
        (t) =>
          !linkedIds.has(t.id) &&
          !(t.icloud_reminder_id && nativeIds.has(t.icloud_reminder_id)) &&
          t.status !== 'cancelled',
      )
      .map((t) => ({
        id: 'crm:' + t.id,
        title: t.title,
        due: t.due_at,
        done: t.status === 'done',
        person: t.customer_id,
        crm: t,
      })),
  ];
  tasks.sort(
    (a, b) =>
      Number(a.done) - Number(b.done) ||
      dueTime(a.due) - dueTime(b.due) ||
      a.title.localeCompare(b.title, 'zh-CN'),
  );
  const sourceStatus = (kind: keyof typeof freshness, name: string) => {
    const { state, updatedAt } = freshness[kind];
    if (state === 'live') return null;
    const when =
      updatedAt &&
      new Date(updatedAt).toLocaleString('zh-CN', {
        timeZone: tz,
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    return (
      <p className="crm-source-note" role="status">
        {state === 'cached'
          ? name +
            (kind === 'calendar' && freshness.calendar.partial ? ' · 部分日期缓存' : ' · 缓存') +
            (when ? ' ' + when : '') +
            (refreshing ? ' · 更新中' : ' · 待更新')
          : state === 'loading'
            ? '正在读取' + name
            : name + '暂未读到'}
      </p>
    );
  };
  function checklistAction(t: TaskRow) {
    if (readOnly) return;
    if (t.native) nativeTask(t, 'done', t.due);
    else void changeCrm(t, 'done', undefined);
  }
  const rowTask = (t: TaskRow) => {
    const day = dueDay(t.due);
    const group = taskGroup(day, t.done, today);
    const dateText = !day
      ? '未定日期'
      : day === today
        ? '今天'
        : label(day, {
            year: day.slice(0, 4) !== today.slice(0, 4) ? 'numeric' : undefined,
            month: 'numeric',
            day: 'numeric',
          });
    const timeText = t.due && t.due.length > 10 && !t.native?.all_day ? ' ' + clock(t.due) : '';
    return (
      <li key={t.id} className="crm-task-entry">
        <div className="crm-task-line">
          <TaskCheck
            done={t.done}
            disabled={readOnly || busy || Boolean(t.crm?.icloud_reminder_id && !t.native)}
            label={(t.done ? '已完成：' : t.native ? '预览完成原提醒：' : '完成 CRM 待办：') + t.title}
            onComplete={() => checklistAction(t)}
          />
          <button
            aria-expanded={openTask === t.id}
            className="crm-row"
            onClick={() => {
              setOpenTask(openTask === t.id ? null : t.id);
              setNextDue(dueDay(t.due) ?? '');
            }}
          >
            <span>
              {t.title}
              <small>
                {t.native ? 'iCloud 工作待办' : 'CRM 客户待办'}
                {(group === '逾期' || t.done) && ' · ' + group}
              </small>
            </span>
            <time dateTime={t.due ?? undefined}>
              {dateText}
              {timeText}
            </time>
          </button>
        </div>
        {openTask === t.id && (
          <div className="crm-item-detail">
            {(t.native?.notes || t.crm?.notes) && <p>{t.native?.notes ?? t.crm?.notes}</p>}
            <div className="crm-actions">
              {t.person && (
                <button className={btn} disabled={readOnly} onClick={() => onCustomer(t.person!)}>
                  原客户
                </button>
              )}
              {t.crm?.icloud_reminder_id && !t.native && (
                <p className="crm-status">原 iCloud 提醒尚未读到，完成或改期需先核对原项。</p>
              )}
            </div>
            {!t.done && (t.native || !t.crm?.icloud_reminder_id) && (
              <div className="crm-actions">
                <input
                  disabled={readOnly}
                  aria-label="新到期日期"
                  className={inputCls}
                  type="date"
                  value={nextDue}
                  onChange={(e) => setNextDue(e.target.value)}
                />
                <button
                  className={btn}
                  disabled={readOnly || !nextDue || busy}
                  onClick={() => (t.native ? nativeTask(t, 'open', nextDue) : void changeCrm(t, 'open', nextDue))}
                >
                  改期
                </button>
              </div>
            )}
          </div>
        )}
      </li>
    );
  };
  function openNote(note: TodayAppleNote, operation: 'update' | 'delete') {
    onIntake({
      text: (operation === 'delete' ? '移至最近删除' : '更新') + ' iCloud 备忘录「' + note.title + '」',
      item: {
        destination: 'apple_note', operation, target_id: note.note_id, etag: note.etag,
        title: note.title, body: note.body,
      },
    });
  }
  function nativeTask(t: TaskRow, status: 'done' | 'open', due: string | null) {
    if (readOnly || !t.native) return;
    onIntake({
      text: (status === 'done' ? '完成' : '改期') + ' iCloud 原提醒「' + t.title + '」',
      item: {
        destination: 'icloud_reminder',
        operation: 'update',
        target_id: t.native.id,
        title: t.title,
        body: t.native.notes,
        status,
        due_at: due,
        ...(t.person ? { customer_id: t.person } : {}),
      },
    });
  }
  async function changeCrm(t: TaskRow, status: 'done' | 'open', due: string | undefined) {
    if (readOnly || !t.crm || t.crm.icloud_reminder_id || lock.current) return;
    lock.current = true;
    setBusy(true);
    setSaveError('');
    try {
      const result = await req<Followup>('api/v1/followups/' + t.crm.id, {
        method: 'PATCH',
        body: JSON.stringify({
          expected_version: t.crm.version,
          destination: 'crm_only',
          status,
          ...(due ? { due_at: new Date(due + 'T00:00:00+08:00').toISOString() } : {}),
        }),
      });
      const read = await req<Followup[]>('api/v1/followups?customer_id=' + t.crm.customer_id);
      if (!read.some((x) => x.id === result.id && x.status === status && (!due || dueDay(x.due_at) === due)))
        throw new Error('原待办尚未读回，请刷新核对。');
      refresh();
    } catch (e) {
      setSaveError(err(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function eventRow(ev: CalendarEntry) {
    const binding = campaigns.find(
      (c) =>
        c.event_binding?.calendar_id === ev.calendar_id &&
        c.event_binding?.event_uid === ev.uid &&
        (c.event_binding?.recurrence_id ?? '') === (ev.recurrence_id ?? ''),
    );
    const rowId = ev.id + '/' + (ev.recurrence_id ?? '');
    return (
      <li key={rowId} className="crm-event-entry">
        <button
          aria-expanded={openEvent === rowId}
          className="crm-row crm-event"
          onClick={() => setOpenEvent(rowId === openEvent ? null : rowId)}
        >
          <time>{ev.all_day ? '全天' : clock(ev.start) + '–' + clock(ev.end)}</time>
          <span>
            {ev.title}
            <small>{[ev.status === 'cancelled' && '已取消', ev.location].filter(Boolean).join(' · ')}</small>
          </span>
          <ChevronDown size={16} className="crm-expand-icon" />
        </button>
        {openEvent === rowId && (
          <div className="crm-item-detail">
            <p className="crm-note-line">{ev.description}</p>
            <div className="crm-actions">
              {binding && (
                <button className={btn} disabled={readOnly} onClick={() => onCampaign(binding.id)}>
                  打开原活动与成员
                </button>
              )}
              {ev.editable ? (
                <button
                  className={btn}
                  disabled={readOnly}
                  onClick={() =>
                    onIntake({
                      text: '更新 iCloud 原日程「' + ev.title + '」',
                      item: {
                        destination: 'icloud_calendar',
                        operation: 'update',
                        target_id: ev.id,
                        etag: ev.etag ?? undefined,
                        title: ev.title,
                        body: ev.description,
                        start: ev.start,
                        end: ev.end,
                      },
                    })
                  }
                >
                  改期、补备注或取消
                </button>
              ) : (
                <small>此原事件当前只读</small>
              )}
            </div>
          </div>
        )}
      </li>
    );
  }
  const days = Array.from({ length: num }, (_, i) => offset(begin, i));
  const selectedEvents = events.filter((e) => eventOverlaps(e, key));
  const pending = tasks.filter((t) => !t.done);
  const groups: Record<ReturnType<typeof taskGroup>, TaskRow[]> = {
    逾期: [], 今天: [], 以后: [], 未定日期: [], 已完成: [],
  };
  for (const t of tasks) groups[taskGroup(dueDay(t.due), t.done, today)].push(t);
  const due = [...groups.逾期, ...groups.今天];
  const homeTasks = due.length ? due.slice(0, 6) : groups.以后.slice(0, 1);
  const filtered = filter === '全部' ? tasks : filter === '未完成' ? pending : groups[filter];
  function dayButton(d: string, selected: string, choose: (day: string) => void, month = false) {
    const count = events.filter((e) => eventOverlaps(e, d)).length;
    const countText =
      freshness.calendar.state === 'live'
        ? count + ' 项日程'
        : count
          ? '缓存中有 ' + count + ' 项日程'
          : '日程待更新';
    return (
      <button
        type="button"
        key={d}
        className={d === selected ? 'selected' : ''}
        aria-label={label(d, { month: 'long', day: 'numeric', weekday: 'long' }) + '，' + countText}
        aria-pressed={d === selected}
        onClick={() => choose(d)}
      >
        {d === selected && (
          <motion.span
            className="crm-date-selection"
            layoutId={view + '-selected-date'}
            transition={{ duration: reduceMotion ? 0 : 0.18 }}
          />
        )}
        {!month && <small>{label(d, { weekday: 'short' })}</small>}
        <strong>{Number(d.slice(-2))}</strong>
        <span className={'crm-date-marker' + (count ? ' filled' : '')} aria-hidden="true" />
      </button>
    );
  }
  const agenda = (
    <>
      {sourceStatus('calendar', 'iCloud 工作日历')}
      <div key={key} className="crm-agenda-day">
        {(view !== 'home' || key !== today) && (
          <h3 className="crm-day-heading">{label(key, { month: 'long', day: 'numeric', weekday: 'long' })}</h3>
        )}
        <ul>{selectedEvents.map(eventRow)}</ul>
        {freshness.calendar.state === 'live' && !selectedEvents.length && (
          <p className="crm-empty">当天没有已约日程。</p>
        )}
      </div>
    </>
  );
  const taskSources = (
    <>
      {sourceStatus('reminders', 'iCloud 工作提醒')}
      {sourceStatus('tasks', 'CRM 待办')}
    </>
  );
  const tasksReady = freshness.reminders.state === 'live' && freshness.tasks.state === 'live';
  const hasBothTaskSources = [freshness.reminders.state, freshness.tasks.state].every(
    (state) => state === 'live' || state === 'cached',
  );
  return (
    <div className="crm-today" data-view={view}>
      <header className="crm-page-head crm-today-head">
        <div>
          <h1>{view === 'home' ? 'Today' : view === 'calendar' ? '工作日历' : '全部待办'}</h1>
          {view === 'home' && (
            <p className="crm-page-date">
              {label(today, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })}
            </p>
          )}
        </div>
        <div className="crm-actions">
          {view !== 'home' && (
            <button className={btn} onClick={onBack}>
              <ChevronLeft size={16} aria-hidden="true" />
              {backLabel}
            </button>
          )}
          <button
            className="crm-refresh"
            aria-label="刷新数据"
            title="刷新数据"
            disabled={readOnly || refreshing}
            aria-busy={refreshing}
            onClick={refresh}
          >
            <RefreshCw size={17} aria-hidden="true" />
          </button>
          {view === 'home' && (
            <button className={btnPrimary + ' crm-record'} disabled={readOnly} onClick={() => onIntake({})}>
              <NotebookPen size={17} aria-hidden="true" />
              记一笔
            </button>
          )}
        </div>
      </header>
      {errors['设备缓存'] && (
        <p role="status" className="crm-source-note">
          设备缓存 · {errors['设备缓存']}
        </p>
      )}
      {saveError && (
        <p role="alert" className="crm-error">
          待办保存失败 · {saveError}
        </p>
      )}
      {view === 'home' && (
        <div className="crm-overview">
          <section className="crm-section crm-schedule" aria-labelledby="crm-agenda-title">
            <header className="crm-section-head">
              <h2 id="crm-agenda-title">
                <CalendarDays size={19} />
                工作日程
              </h2>
              <button
                className="crm-section-link"
                onClick={() => onView({view:'calendar',date:key})}
              >
                完整日历
                <ChevronRight size={15} />
              </button>
            </header>
            <div className="crm-week crm-agenda-week" role="group" aria-label="未来七天">
              {days.slice(0, 7).map((d) => dayButton(d, key, date => onViewChange({view:'home',date})))}
            </div>
            {agenda}
          </section>
          <section className="crm-section crm-tasks" aria-labelledby="crm-tasks-title">
            <header className="crm-section-head">
              <h2 id="crm-tasks-title">
                <ListChecks size={19} />
                待跟进
                {hasBothTaskSources && (
                  <span className="crm-followup-total">{pending.length}{!tasksReady && ' · 含缓存'}</span>
                )}
              </h2>
              <button
                className="crm-section-link"
                onClick={() => onView({view:'tasks'})}
              >
                全部待办
                <ChevronRight size={15} />
              </button>
            </header>
            {taskSources}
            {hasBothTaskSources && pending.length > 0 && (
              <div className="crm-followup-counts" aria-label="未完成待办分布">
                {groups.逾期.length > 0 && <span>逾期 <b>{groups.逾期.length}</b></span>}
                <span>今天 <b>{groups.今天.length}</b></span>
                <span>以后 <b>{groups.以后.length}</b></span>
                <span>未定日期 <b>{groups.未定日期.length}</b></span>
              </div>
            )}
            {!due.length && homeTasks.length > 0 && hasBothTaskSources && (
              <p className="crm-followup-next">下次跟进</p>
            )}
            <ul>{homeTasks.map(rowTask)}</ul>
            {tasksReady && !pending.length && <p className="crm-empty">暂无待跟进事项。</p>}
          </section>
          <RecentWorkPanel report={recentWork} status={sourceStatus('recentWork', '近期工作')}
            offline={readOnly || !navigator.onLine} onCustomer={onCustomer} onCampaign={onCampaign} onScreening={onScreening} />
          <section className="crm-section crm-memos" aria-labelledby="crm-memos-title">
            <header className="crm-section-head">
              <h2 id="crm-memos-title">
                <NotebookPen size={19} />
                工作备忘
              </h2>
            </header>
            <h3 className="crm-note-source">iCloud 备忘录</h3>
            {sourceStatus('appleNotes', 'iCloud 备忘录')}
            {appleNotes.map((note) => (
              <article className="crm-memo" key={note.note_id}>
                <time dateTime={note.modified_at}>{label(dayKey(note.modified_at), { month: 'short', day: 'numeric' })}</time>
                <div>
                  <strong>{note.title}</strong>
                  <p>{note.body}</p>
                  <div className="crm-note-actions">
                    <button className="crm-link" disabled={readOnly || freshness.appleNotes.state !== 'live'} onClick={() => openNote(note, 'update')}>编辑</button>
                    <button className="crm-link" disabled={readOnly || freshness.appleNotes.state !== 'live'} onClick={() => openNote(note, 'delete')}>移至最近删除</button>
                  </div>
                </div>
              </article>
            ))}
            {freshness.appleNotes.state === 'live' && !appleNotes.length && <p className="crm-empty">暂无经 CRM 创建的 iCloud 备忘。</p>}
            <h3 className="crm-note-source">CRM 工作备忘</h3>
            {sourceStatus('memos', 'CRM 备忘')}
            {memos.slice(0, 8).map((m) => (
              <article className="crm-memo" key={m.id}>
                <time dateTime={m.created_at}>
                  {label(dayKey(m.created_at), { month: 'short', day: 'numeric' })}
                </time>
                <div>
                  {m.title && <strong>{m.title}</strong>}
                  <p>{m.body}</p>
                </div>
                {m.customer_id && (
                  <button disabled={readOnly} className="crm-link" onClick={() => onCustomer(m.customer_id!)}>
                    原客户
                  </button>
                )}
              </article>
            ))}
            {freshness.memos.state === 'live' && !memos.length && <p className="crm-empty">暂无 CRM 工作备忘。</p>}
          </section>
        </div>
      )}
      {view === 'tasks' && (
        <section className="crm-section">
          <LayoutGroup id="today-task-filters">
            <div className="crm-segments crm-filter-segments" role="group" aria-label="筛选待办">
              {todayTaskFilters.map((s) => (
                <button aria-pressed={s === filter} key={s} onClick={() => onViewChange({view:'tasks',filter:s})}>
                  {s === filter && (
                    <motion.span
                      className="crm-selection"
                      layoutId="selection"
                      transition={{ duration: reduceMotion ? 0 : 0.18 }}
                    />
                  )}
                  <span>{s}</span>
                </button>
              ))}
            </div>
          </LayoutGroup>
          {taskSources}
          <ul>{filtered.map(rowTask)}</ul>
          {tasksReady && !filtered.length && <p className="crm-empty">暂无此类待办。</p>}
        </section>
      )}
      {view === 'calendar' && (
        <section className="crm-section">
          <div className="crm-calendar-controls">
            <div className="crm-actions">
              <button
                className={btn}
                aria-label="上个日期范围"
                onClick={() =>
                  setAnchor(mode === '月' ? monthStart(anchor, -1) : offset(anchor, -(mode === '周' ? 7 : 1)))
                }
              >
                <ChevronLeft size={16} />
              </button>
              <input
                type="date"
                aria-label="查看日期"
                className={inputCls}
                value={anchor}
                onChange={(e) => {
                  if (e.target.value) setAnchor(e.target.value);
                }}
              />
              <button
                className={btn}
                aria-label="下个日期范围"
                onClick={() =>
                  setAnchor(mode === '月' ? monthStart(anchor, 1) : offset(anchor, mode === '周' ? 7 : 1))
                }
              >
                <ChevronRight size={16} />
              </button>
            </div>
            <LayoutGroup id="today-calendar-mode">
              <div className="crm-segments" role="group" aria-label="日历视图">
                {(['日', '周', '月'] as const).map((v) => (
                  <button key={v} aria-pressed={v === mode} onClick={() => onViewChange({view:'calendar',date:anchor,mode:v})}>
                    {v === mode && (
                      <motion.span
                        className="crm-selection"
                        layoutId="selection"
                        transition={{ duration: reduceMotion ? 0 : 0.18 }}
                      />
                    )}
                    <span>{v}</span>
                  </button>
                ))}
              </div>
            </LayoutGroup>
            <button disabled={readOnly} className="crm-link" onClick={() => onCampaign()}>
              活动记录
            </button>
          </div>
          {mode !== '日' && (
            <>
              <p className="crm-period">
                {label(begin, { month: 'long', day: 'numeric' })} 至{' '}
                {label(offset(end, -1), { month: 'long', day: 'numeric' })} · 北京时间
              </p>
              {mode === '月' && (
                <div className="crm-weekdays" aria-hidden="true">
                  {['一', '二', '三', '四', '五', '六', '日'].map((day) => (
                    <span key={day}>周{day}</span>
                  ))}
                </div>
              )}
              <div className={'crm-week' + (mode === '月' ? ' crm-month' : '')} role="group" aria-label="选择日期">
                {days.map((d) => dayButton(d, anchor, setAnchor, mode === '月'))}
              </div>
            </>
          )}
          {agenda}
        </section>
      )}
    </div>
  );
}
