import { useCallback, useEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, ListChecks, NotebookPen, UsersRound } from 'lucide-react';
import type { CalendarEntry, CampaignListItem, Followup, Memo, TodayResult, WorkReminder } from '@insurance-crm/shared';
import { req, api } from '../api.js';
import { btn, btnPrimary, inputCls } from '../lib/ui.js';
import type { IntakeStart } from './IntakePanel.js';

export type TodayView = 'home' | 'calendar' | 'tasks';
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
  return new Date(s).toLocaleTimeString('zh-CN', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false });
}
function eventOverlaps(e: CalendarEntry, key: string) {
  const begin = Date.parse(key + 'T00:00:00+08:00');
  return Date.parse(e.start) < begin + 86400000 && Date.parse(e.end) > begin;
}
function dueDay(s: string | null) {
  return s ? (s.length === 10 ? s : dayKey(s)) : null;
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
  view,
  onView,
  onDesk,
  onIntake,
  onCampaign,
  onCustomer,
  onSource,
  revision,
  onBack,
}: {
  view: TodayView;
  onView: (v: TodayView) => void;
  onDesk: () => void;
  onIntake: (s: IntakeStart) => void;
  onCampaign: (id?: string) => void;
  onCustomer: (id: string) => void;
  onSource: (s: TodayResult) => void;
  revision: number;
  onBack?: () => void;
}) {
  const today = dayKey(new Date());
  const [anchor, setAnchor] = useState(today);
  const [mode, setMode] = useState<'日' | '周' | '月'>(()=>window.matchMedia('(max-width: 760px)').matches?'日':'周');
  const [source, setSource] = useState<TodayResult | null>(null);
  const [serverTasks, setServerTasks] = useState<Followup[]>([]);
  const [memos, setMemos] = useState<Memo[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignListItem[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const [filter, setFilter] = useState('未完成');
  const [openTask, setOpenTask] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [nextDue, setNextDue] = useState('');
  const [openEvent, setOpenEvent] = useState<string | null>(null);
  const key = view === 'calendar' ? anchor : today;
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
  const fetchData = useCallback(
    async (isCurrent: () => boolean) => {
      setLoading(true);
      setSource(null);
      setErrors({});
      setOpenEvent(null);
      const params = new URLSearchParams({
        from: new Date(begin + 'T00:00:00+08:00').toISOString(),
        to: new Date(end + 'T00:00:00+08:00').toISOString(),
      });
      const handle = <T,>(name: string, work: Promise<T>, commit: (v: T) => void) =>
        work
          .then((v) => {
            if (isCurrent()) commit(v);
          })
          .catch((e) => {
            if (isCurrent()) setErrors((old) => ({ ...old, [name]: err(e) }));
          });
      await Promise.all([
        handle('iCloud', req<TodayResult>('api/v1/today?' + params), (v) => {
          setSource(v);
          onSource(v);
        }),
        handle('CRM 待办', req<Followup[]>('api/v1/followups'), setServerTasks),
        handle('工作备忘', req<Memo[]>('api/v1/memos'), setMemos),
        handle('活动记录', api.getCampaigns(), setCampaigns),
      ]);
      if (isCurrent()) setLoading(false);
    },
    [begin, end, onSource],
  );
  useEffect(() => {
    let current = true;
    void fetchData(() => current);
    return () => {
      current = false;
    };
  }, [fetchData, revision, tick]);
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
      (a.due ?? '9999').localeCompare(b.due ?? '9999') ||
      a.title.localeCompare(b.title, 'zh-CN'),
  );
  const sourceStatus = (k: 'calendar' | 'reminders') => {
    const s = source?.[k];
    return !s || s.status !== 'ready' ? (
      <p className="crm-status">
        {loading ? '正在读取' : k === 'calendar' ? '日历待核，当前范围的空档未知' : 'iCloud 工作提醒尚未更新'}
        {s?.message ? ' · ' + s.message : ''}
        {s?.last_success_at ? ' · 上次成功 ' + new Date(s.last_success_at).toLocaleString('zh-CN') : ''}
      </p>
    ) : null;
  };
  const rowTask = (t: TaskRow) => {
    const group = taskGroup(dueDay(t.due), t.done, today);
    return (
      <li key={t.id}>
        <button
          className="crm-row"
          onClick={() => {
            setOpenTask(openTask === t.id ? null : t.id);
            setNextDue(dueDay(t.due) ?? '');
          }}
        >
          <ListChecks size={18} />
          <span>
            {t.title}
            <small>
              {t.native ? 'iCloud 工作待办' : 'CRM 客户待办'} · {group}
            </small>
          </span>
          <time>
            {t.due ? dueDay(t.due) + (t.due.length > 10 && !t.native?.all_day ? ' ' + clock(t.due) : '') : '未定日期'}
          </time>
        </button>
        {openTask === t.id && (
          <div className="crm-item-detail">
            {(t.native?.notes || t.crm?.notes) && <p>{t.native?.notes ?? t.crm?.notes}</p>}
            <div className="crm-actions">
              {t.person && (
                <button className={btn} onClick={() => onCustomer(t.person!)}>
                  原客户
                </button>
              )}
              {t.native && !t.done && (
                <button className={btn} onClick={() => nativeTask(t, 'done', t.due)}>
                  完成原提醒
                </button>
              )}
              {t.crm?.icloud_reminder_id && !t.native && (
                <p className="crm-status">原 iCloud 提醒尚未读到，完成或改期需先核对原项。</p>
              )}
              {t.crm && !t.crm.icloud_reminder_id && !t.done && (
                <button className={btn} disabled={busy} onClick={() => void changeCrm(t, 'done', undefined)}>
                  在 CRM 完成
                </button>
              )}
            </div>
            {!t.done && (t.native || !t.crm?.icloud_reminder_id) && (
              <div className="crm-actions">
                <input
                  aria-label="新到期日期"
                  className={inputCls}
                  type="date"
                  value={nextDue}
                  onChange={(e) => setNextDue(e.target.value)}
                />
                <button
                  className={btn}
                  disabled={!nextDue || busy}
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
  function nativeTask(t: TaskRow, status: 'done' | 'open', due: string | null) {
    if (!t.native) return;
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
    if (!t.crm || t.crm.icloud_reminder_id || lock.current) return;
    lock.current = true;
    setBusy(true);
    setErrors((old) => ({ ...old, 保存待办: '' }));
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
      setTick((x) => x + 1);
    } catch (e) {
      setErrors((old) => ({ ...old, 保存待办: err(e) }));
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
      <li key={rowId}>
        <button className="crm-row crm-event" onClick={() => setOpenEvent(rowId === openEvent ? null : rowId)}>
          <time>{ev.all_day ? '全天' : clock(ev.start) + '–' + clock(ev.end)}</time>
          <span>
            {ev.title}
            <small>{ev.location || (ev.status === 'cancelled' ? '已取消' : 'iCloud 工作日历')}</small>
          </span>
          <ChevronRight size={16} />
        </button>
        {openEvent === rowId && (
          <div className="crm-item-detail">
            <p className="crm-note-line">{ev.description}</p>
            <div className="crm-actions">
              {binding && (
                <button className={btn} onClick={() => onCampaign(binding.id)}>
                  打开原活动与成员
                </button>
              )}
              {ev.editable ? (
                <button
                  className={btn}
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
                  改期或取消原日程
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
  const due = tasks.filter((t) => !t.done && t.due && dueDay(t.due)! <= today);
  const filtered = tasks.filter(
    (t) => filter === '全部' || (filter === '未完成' ? !t.done : taskGroup(dueDay(t.due), t.done, today) === filter),
  );
  return (
    <div className="crm-today">
      <header className="crm-page-head">
        <div>
          <p className="crm-eyebrow">
            {view === 'home'
              ? label(today, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })
              : '今日'}
          </p>
          <h1>{view === 'home' ? '今日' : view === 'calendar' ? '工作日历' : '全部待办'}</h1>
        </div>
        <div className="crm-actions">
          {view !== 'home' && (
            <button className={btn} onClick={() => (onBack ? onBack() : onView('home'))}>
              {onBack ? '回原客户' : '返回今日'}
            </button>
          )}
          <button className={btn} onClick={() => setTick((x) => x + 1)}>
            刷新
          </button>
          {view === 'home' && (
            <>
              <button className={btn} onClick={onDesk}>
                <UsersRound size={16} />
                继续筛客
              </button>
              <button className={btnPrimary} onClick={() => onIntake({})}>
                <NotebookPen size={16} />
                记一笔
              </button>
            </>
          )}
        </div>
      </header>
      {Object.entries(errors)
        .filter(([, v]) => v)
        .map(([k, v]) => (
          <p role="alert" key={k} className="crm-error">
            {k} · {v}
          </p>
        ))}
      {view === 'home' && (
        <>
          <div className="crm-columns">
            <section className="crm-section">
              <header className="crm-section-head">
                <h2>
                  <CalendarDays size={18} />
                  今天已约
                </h2>
                <button
                  className="crm-link"
                  onClick={() => {
                    setAnchor(today);
                    onView('calendar');
                  }}
                >
                  完整日历
                </button>
              </header>
              {sourceStatus('calendar')}
              <ul>{selectedEvents.map(eventRow)}</ul>
              {source?.calendar.status === 'ready' && !selectedEvents.length && (
                <p className="crm-empty">今天没有已约日程。</p>
              )}
            </section>
            <section className="crm-section">
              <header className="crm-section-head">
                <h2>
                  <ListChecks size={18} />
                  今天要做
                </h2>
                <button className="crm-link" onClick={() => onView('tasks')}>
                  全部待办
                </button>
              </header>
              {sourceStatus('reminders')}
              <ul>{due.slice(0, 6).map(rowTask)}</ul>
              {!loading && !due.length && <p className="crm-empty">已读取的工作中没有到期事项。</p>}
            </section>
          </div>
          <section className="crm-section">
            <header className="crm-section-head">
              <h2>未来一周</h2>
              <button className="crm-link" onClick={() => onCampaign()}>
                活动记录
              </button>
            </header>
            <div className="crm-week">
              {days.slice(0, 7).map((d) => (
                <button
                  key={d}
                  className={d === today ? 'selected' : ''}
                  onClick={() => {
                    setAnchor(d);
                    setMode('日');
                    onView('calendar');
                  }}
                >
                  <small>{label(d, { weekday: 'short' })}</small>
                  <strong>{Number(d.slice(-2))}</strong>
                  <span>
                    {source?.calendar.status === 'ready'
                      ? events.filter((e) => eventOverlaps(e, d)).length + ' 项'
                      : '待读取'}
                  </span>
                </button>
              ))}
            </div>
          </section>
          <section className="crm-section">
            <header className="crm-section-head">
              <h2>最近工作备忘</h2>
              <button className="crm-link" onClick={() => onIntake({})}>
                记一笔
              </button>
            </header>
            {memos.slice(0, 8).map((m) => (
              <article className="crm-memo" key={m.id}>
                <time>{dayKey(m.created_at)}</time>
                <div>
                  {m.title && <strong>{m.title}</strong>}
                  <p>{m.body}</p>
                </div>
                {m.customer_id && (
                  <button className="crm-link" onClick={() => onCustomer(m.customer_id!)}>
                    原客户
                  </button>
                )}
              </article>
            ))}
            {!loading && !errors['工作备忘'] && !memos.length && <p className="crm-empty">暂无工作备忘。</p>}
          </section>
        </>
      )}
      {view === 'tasks' && (
        <section className="crm-section">
          <div className="crm-segments">
            {['未完成', '逾期', '今天', '以后', '未定日期', '已完成', '全部'].map((s) => (
              <button aria-pressed={s === filter} key={s} onClick={() => setFilter(s)}>
                {s}
              </button>
            ))}
          </div>
          {sourceStatus('reminders')}
          <ul>{filtered.map(rowTask)}</ul>
          {!loading && !filtered.length && <p className="crm-empty">已读取的工作中暂无此类待办。</p>}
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
                onClick={() => setAnchor(mode === '月' ? monthStart(anchor, 1) : offset(anchor, mode === '周' ? 7 : 1))}
              >
                <ChevronRight size={16} />
              </button>
            </div>
            <div className="crm-segments">
              {(['日', '周', '月'] as const).map((v) => (
                <button key={v} aria-pressed={v === mode} onClick={() => setMode(v)}>
                  {v}
                </button>
              ))}
            </div>
            <button className="crm-link" onClick={() => onCampaign()}>
              活动记录
            </button>
          </div>
          {sourceStatus('calendar')}
          <p className="crm-period">
            {begin} 至 {offset(end, -1)} · 北京时间
          </p>
          {mode !== '日' && (
            <div className={'crm-week ' + (mode === '月' ? 'crm-month' : '')}>
              {days.map((d) => (
                <button className={d === anchor ? 'selected' : ''} onClick={() => setAnchor(d)} key={d}>
                  <small>{label(d, { weekday: 'short' })}</small>
                  <strong>{Number(d.slice(-2))}</strong>
                  <span>
                    {source?.calendar.status === 'ready'
                      ? events.filter((e) => eventOverlaps(e, d)).length + ' 项'
                      : '待读取'}
                  </span>
                </button>
              ))}
            </div>
          )}
          <h3 className="crm-day-heading">{label(anchor, { month: 'long', day: 'numeric', weekday: 'long' })}</h3>
          <ul>{selectedEvents.map(eventRow)}</ul>
          {source?.calendar.status === 'ready' && !selectedEvents.length && (
            <p className="crm-empty">工作日历中没有已约日程。</p>
          )}
        </section>
      )}
    </div>
  );
}
