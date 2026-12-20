import { useEffect, useState } from 'react';
import type { Followup, TodayResult } from '@insurance-crm/shared';
import { req } from '../api.js';
import { dayRange, overlaps, preciseTime } from '../lib/availability.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { identityHint } from '../lib/customer-identity.js';
import { taskListUrl } from '../lib/task-workflow.js';
import { todayCacheSession, todayInvalidated } from '../lib/today-cache.js';
import { eventTime } from '../lib/today-date.js';
import './task-schedule.css';

type Result = {
  key:string; calendar?:TodayResult['calendar']; reminders?:TodayResult['reminders']; tasks?:Followup[];
  calendarError?:string; remindersError?:string; taskError?:string;
};
const problem = (err:unknown) => err instanceof Error ? err.message : '读取中断';
export function useScheduleReview(due?:string|null, customerId?:string, skipId?:string) {
  const day = preciseTime(due) ? beijingTime(due).slice(0,10) : '';
  const [response, setResponse] = useState<Result>();
  const [consent, setConsent] = useState('');
  const [attempt, setAttempt] = useState(0);
  const session = typeof window !== 'undefined' ? todayCacheSession() : null;
  const key = JSON.stringify([day,attempt,session]);
  const choice = JSON.stringify([key,due,customerId,skipId]);
  const refresh = () => setAttempt(x => x+1);
  useEffect(() => { setConsent(''); }, [choice]);
  useEffect(() => {
    // Closing a review and reopening it on the same date must reload the sources.
    setResponse(undefined);
    if (!day) return;
    const otherTab=(e:StorageEvent)=>{if(e.key===todayInvalidated)refresh()};
    const result:Result = { key };
    const ctrl = new AbortController();
    const timer = window.setTimeout(async () => {
      const opts = { signal:ctrl.signal };
      const params = new URLSearchParams(dayRange(day));
      await Promise.all([
        req<TodayResult>('api/v1/today?' + params,opts)
          .then(data => { result.calendar = data.calendar; result.reminders = data.reminders; })
          .catch(e => { result.calendarError = problem(e); result.remindersError = problem(e); }),
        req<Followup[]>(taskListUrl + '&status=open',opts)
          .then(rows => { result.tasks = rows; })
          .catch(e => { result.taskError = problem(e); }),
      ]);
      clearTimeout(expired);
      if (!ctrl.signal.aborted && session === todayCacheSession()) setResponse(result);
    }, 200);
    const expired = window.setTimeout(() => {
      ctrl.abort();
      // Keep whichever source answered, even when the other one times out.
      if (session === todayCacheSession()) setResponse({...result,
        ...(!result.calendar && !result.calendarError ? {calendarError:'日历读取超时'} : {}),
        ...(!result.tasks && !result.taskError ? {taskError:'待办读取超时'} : {}),
      });
    }, 10000);
    window.addEventListener('online',refresh);
    window.addEventListener(todayInvalidated,refresh);
    window.addEventListener('storage',otherTab);
    return () => {
      window.removeEventListener('online',refresh);
      window.removeEventListener(todayInvalidated,refresh);
      window.removeEventListener('storage',otherTab);
      clearTimeout(timer); clearTimeout(expired); ctrl.abort();
    };
  }, [day,key,session]);
  if (!day || !due) return { blocked:false, panel:null };
  if (response?.key !== key) return { blocked:true, panel:<small role="status">正在核对工作日历与 CRM 承诺…</small> };
  const { calendar, reminders, tasks } = response;
  const missing = [
    calendar?.status !== 'ready' && '工作日历',
    (!reminders || reminders.status !== 'ready') && 'iCloud 工作提醒',
    !tasks && 'CRM 待办',
  ].filter(Boolean);
  const { meetings, commitments, reminders: unlinkedReminders, reminderAllDay, allDay } =
    overlaps(due,calendar?.items ?? [],tasks ?? [],skipId,reminders?.items ?? []);
  const errors = [
    response.calendarError,calendar?.status!=='ready' && calendar?.message,
    response.remindersError,reminders?.status!=='ready' && reminders?.message,
    response.taskError,
  ].filter((message):message is string => !!message && !message.includes('空档未知'));
  const conflict = meetings.length + commitments.length + unlinkedReminders.length > 0;
  const confirm = conflict || missing.length > 0;
  const accepted = consent === choice;
  return {
    blocked: confirm && !accepted,
    panel:<div className="schedule-review" data-warning={confirm||undefined} aria-live="polite">
      <strong>{conflict?'时间重叠，请改时或确认并行':missing.length?'空档未知':'未发现同时段日程或同刻承诺'} · <span className="whitespace-nowrap">{beijingTime(due)} 北京</span></strong>
      {meetings.map(e=><p key={e.id+'/'+e.recurrence_id}>工作日历 · {e.title || '未命名日程'} · <span className="whitespace-nowrap">{eventTime(e)}</span></p>)}
      {commitments.map(t=><p key={t.id}>CRM 待办 · {t.customer_id===customerId?'同一客户 · ':''}
        {t.customer_name} {identityHint(t.customer_id,t.customer_phone_last4)} · {t.title}（同刻到期，未设时长）</p>)}
      {unlinkedReminders.map(r=><p key={'reminder/'+r.id}>iCloud 工作提醒 · {r.title}（同刻到期，尚未关联 CRM）</p>)}
      {allDay.map(e=><p key={e.id+'/'+e.recurrence_id}>全天提示 · {e.title}（未占用具体时刻）</p>)}
      {reminderAllDay.map(r=><p key={'reminder-day/'+r.id}>全天提醒 · {r.title}（尚未关联 CRM，未占用具体时刻）</p>)}
      {!!missing.length && <p>{missing.join('、')}未读全，空档未知。{errors.join('、')}{' '}
        <button className="crm-link" type="button" onClick={refresh}>重新核对</button></p>}
      {confirm && <label><input type="checkbox" checked={accepted} onChange={e=>setConsent(e.target.checked?choice:'')}/>
        {conflict?'已核对，仍按此时间并行安排':'已另行核实，按此时间安排'}</label>}
    </div>,
  };
}
