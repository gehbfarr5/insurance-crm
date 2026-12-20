import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { openCommitments, openUnlinkedReminderItems } from '../lib/availability.js';
import { identityHint } from '../lib/customer-identity.js';
import { beijingTime } from '../lib/campaign-workflow.js';
import { conflictsWithPreference, type CalendarEntry, type Followup, type WorkReminder } from '@insurance-crm/shared';
import { dayKey, dayLabel, clock } from '../lib/today-date.js';
import {
  calendarDays, calendarPeriod, calendarTotals, midnight, positionCalendarEvents, type CalendarSlice,
} from '../lib/calendar-layout.js';
import { DatePickerPopover, MiniMonthCalendar } from './DatePicker.js';
import { Segmented } from './Motion.js';
import './work-calendar.css';

type Mode = '日' | '周' | '月';
type OpenEvent = (event:CalendarEntry, trigger:MouseEvent<HTMLButtonElement>) => void;
type Select = (day:string, direction?:number) => void;
type Days = ReturnType<typeof calendarDays>;
const weekdays = ['一','二','三','四','五','六','日'];
const hours = Array.from({length:24}, (_,i) => i);
const dateTitle = (day:string) => dayLabel(day,{month:'long',day:'numeric',weekday:'long'});
const shortDate = (day:string) => dayLabel(day,{month:'numeric',day:'numeric'});
const cancelled = (row:CalendarSlice) => row.event.status === 'cancelled';
const description = (row:CalendarSlice) => [
  cancelled(row) && '已取消', row.label, row.event.title || '未命名日程', row.event.location,
].filter(Boolean).join(' · ');

function Agenda({day,rows,live,onOpen,onDay}:{
  day:string; rows:CalendarSlice[]; live:boolean; onOpen:OpenEvent; onDay:Select;
}) {
  return <section className="wc-agenda" aria-label="当天议程">
    <header>
      <h3>{dateTitle(day)}</h3>
      <button type="button" className="wc-link" onClick={() => onDay(day)}>单日详情<ChevronRight size={13}/></button>
    </header>
    {live && !rows.length && <p>当天没有已约日程。</p>}
    {!live && <p>日历尚未更新，空档待核实。</p>}
    {rows.map(row => <button key={row.key} type="button" className="wc-entry" onClick={e=>onOpen(row.event,e)}
      data-cancelled={cancelled(row)||undefined}>
      <small>{cancelled(row) ? '已取消 · ' : ''}{row.label}{row.event.recurrence_id ? ' · 重复日程' : ''}</small>
      <span>{row.event.title || '未命名日程'}</span>
      {row.event.location && <small>{row.event.location}</small>}
    </button>)}
  </section>;
}

function Week({days,anchor,select,onDay,onOpen,todayTick}:{
  days:Days; anchor:string; select:Select; onDay:Select; onOpen:OpenEvent; todayTick:number;
}) {
  const [now,setNow] = useState(() => new Date());
  const scroller = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const active = useRef<HTMLButtonElement>(null);
  const today = dayKey(now);
  const minute = (now.getTime()-midnight(today))/60_000;
  useEffect(() => {
    const tick = () => setNow(new Date());
    const timer = window.setInterval(tick,30_000);
    document.addEventListener('visibilitychange',tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',tick);
    };
  },[]);
  // Jump just once on navigation. Fetch completion and clock updates must leave the reader's scroll alone.
  useLayoutEffect(() => {
    const scroll = scroller.current;
    const body = grid.current;
    if (!scroll || !body) return;
    const clockNow = new Date();
    const startMinute = dayKey(clockNow)===anchor ? (clockNow.getTime()-midnight(anchor))/60_000 : 9*60;
    const heading = body.previousElementSibling?.clientHeight ?? 0;
    scroll.scrollTop = Math.max(0,body.clientHeight * startMinute/1440 - (scroll.clientHeight-heading)*0.32);
    if (active.current) {
      const rect = active.current.getBoundingClientRect();
      const box = scroll.getBoundingClientRect();
      if (rect.left < box.left+54 || rect.right > box.right)
        scroll.scrollLeft += rect.left-box.left + (rect.width-box.width)/2;
    }
  },[anchor,todayTick]);

  return <div className="wc-week" role="region" aria-label="周时间轴，上海时间" tabIndex={0} ref={scroller}>
    <div className="wc-week-body">
      <div className="wc-week-head">
        <div className="wc-corner">GMT+8</div>
        {days.map(({day},index) => <button type="button" className="wc-week-date" key={day}
          ref={anchor===day ? active : undefined} onClick={()=>select(day)} aria-label={dateTitle(day)}
          aria-pressed={anchor===day} aria-current={today===day ? 'date' : undefined}>
          周{weekdays[index]} <span>{Number(day.slice(-2))}</span>
        </button>)}
        <div className="wc-corner">全天</div>
        {days.map(({day,rows}) => {
          const all = rows.filter(row=>row.event.all_day && !cancelled(row));
          const removed = rows.filter(cancelled).length;
          return <div className="wc-all" key={day}>
            {all.slice(0,2).map(row=><button type="button" key={row.key} className="wc-chip"
              title={description(row)} onClick={e=>onOpen(row.event,e)}>
              {row.continuesBefore && '← '}{row.event.title || '未命名日程'}{row.continuesAfter && ' →'}
            </button>)}
            {all.length>2 && <button type="button" className="wc-more" onClick={()=>onDay(day)}>另有 {all.length-2} 项</button>}
            {removed>0 && <button type="button" className="wc-more" onClick={()=>onDay(day)}>已取消 {removed} 项</button>}
          </div>;
        })}
      </div>
      <div className="wc-hours" ref={grid}>
        <div className="wc-axis" aria-hidden="true">
          {hours.map(hour=><div key={hour}>{String(hour).padStart(2,'0')}:00</div>)}
        </div>
        {days.map(({day,rows})=><div className="wc-lane" key={day} data-today={today===day||undefined}
          data-selected={anchor===day||undefined} role="group" aria-label={dateTitle(day)}>
          {positionCalendarEvents(rows).map(row => <button type="button" className="wc-block"
            key={row.key} onClick={e=>onOpen(row.event,e)} aria-label={description(row)} title={description(row)}
            style={{top:row.top+'%',bottom:row.bottom+'%',left:(row.column/row.columns)*100+'%',
              width:(100/row.columns)+'%'}}>
            <span>{row.event.title || '未命名日程'}</span>
            <small>{row.label}</small>
          </button>)}
          {day===today && <div className="wc-now" role="img" aria-label={'当前时间 '+clock(now.toISOString())}
            style={{top:minute/14.4+'%'}}><span>{clock(now.toISOString())}</span></div>}
        </div>)}
      </div>
    </div>
  </div>;
}

function Month({days,anchor,today,select,onOpen,onDay}:{
  days:Days; anchor:string; today:string; select:Select; onOpen:OpenEvent; onDay:Select;
}) {
  const month = anchor.slice(0,7);
  const visible = days.slice(0,days[35].day.startsWith(month) ? 42 : 35);
  return <div className="wc-month" role="group" aria-label="月日历">
    {weekdays.map(w=><div key={w} className="wc-weekday">周{w}</div>)}
    {visible.map(({day,rows}) => {
      const active = rows.filter(r => !cancelled(r));
      const removed = rows.length-active.length;
      const summary = (active.length ? '，'+active.length+' 项安排' : '')+(removed ? '，已取消 '+removed+' 项' : '');
      return <div key={day} className="wc-cell" data-outside={!day.startsWith(month)||undefined}
        data-today={day===today||undefined} data-selected={day===anchor||undefined}>
        <button type="button" className="wc-cell-day" aria-label={dateTitle(day)+summary} aria-pressed={day===anchor}
          aria-current={day===today?'date':undefined} onClick={()=>select(day)}>
          <span>{Number(day.slice(-2))}</span>
          <i className="wc-dots" aria-hidden="true">
            {active.slice(0,3).map(row=><i key={row.key}/>)}
            {removed>0 && <i data-cancelled/>}
          </i>
        </button>
        {rows.slice(0,2).map(row=><button key={row.key} type="button" title={description(row)}
          className="wc-chip" onClick={e=>onOpen(row.event,e)} data-cancelled={cancelled(row)||undefined}>
          {cancelled(row) ? '已取消' : row.event.all_day ? '全天' : row.continuesBefore ? '续' : row.continuesAfter ? row.label : row.label.slice(0,5)} {row.event.title || '未命名日程'}
        </button>)}
        {rows.length>2 && <button type="button" className="wc-more" onClick={()=>onDay(day)}>另有 {rows.length-2} 项</button>}
      </div>;
    })}
  </div>;
}

export function WorkCalendar({days,anchor,mode,direction,events,live,readOnly,dayAgenda,status,select,onMode,onOpen,onCampaign,
  commitments=[],tasksLive=false,reminders=[],remindersLive=true,customerId,onTask}:{
  commitments?:Followup[];tasksLive?:boolean;reminders?:WorkReminder[];remindersLive?:boolean;customerId?:string;
  onTask?:(id:string,event:MouseEvent<HTMLButtonElement>)=>void;
  days:string[]; anchor:string; mode:Mode; direction:number; events:CalendarEntry[];
  live:boolean; readOnly:boolean; dayAgenda:ReactNode; status:ReactNode; select:Select;
  onMode:(mode:Mode,day:string)=>void; onOpen:OpenEvent; onCampaign:()=>void;
}) {
  const [todayTick,resetToday] = useState(0);
  const today = dayKey(new Date());
  const range = calendarDays(days,events);
  const selectedRows = range.find(d=>d.day===anchor)?.rows ?? [];
  const scheduled = new Set(range.filter(d=>d.rows.some(row=>!cancelled(row))).map(d=>d.day));
  const all = openCommitments(commitments);
  const own = customerId ? all.filter(t=>t.customer_id===customerId) : [];
  const period = all.filter(t=>t.customer_id!==customerId && days.includes(beijingTime(t.due_at).slice(0,10)));
  const external = openUnlinkedReminderItems(reminders);
  const externalPeriod = external.filter(r=>days.includes(beijingTime(r.due_at).slice(0,10)));
  const row = (t:Followup) => <button type="button" className="cal-commitment" key={t.id} disabled={readOnly || !onTask}
    onClick={e=>onTask?.(t.id,e)}>
    <time>{beijingTime(t.due_at)}</time><span>{t.title} · {t.customer_name} · {identityHint(t.customer_id,t.customer_phone_last4)}</span>
    {conflictsWithPreference(t,t.phone_restriction) && <span>{t.phone_restriction}</span>}
  </button>;
  const counts = calendarTotals(range,mode==='月' ? anchor.slice(0,7) : undefined);
  const dayMode = (day:string) => onMode('日',day);
  const label = mode==='月' ? dayLabel(anchor,{year:'numeric',month:'long'})
    : mode==='周' ? shortDate(days[0])+' – '+shortDate(days[6]) : dateTitle(anchor);
  return <section className="ac-full-cal wc" aria-label="工作日历">
    <div className="ac-full-cal-bar">
      <div className="today-head-actions">
        <button type="button" className="crm-control" onClick={()=>{select(dayKey(new Date()));resetToday(n=>n+1)}}>今天</button>
        <button type="button" className="ac-cal-nav-btn" aria-label="上个日期范围"
          onClick={()=>select(calendarPeriod(anchor,mode,-1),-1)}><ChevronLeft size={14}/></button>
        <DatePickerPopover value={anchor} ariaLabel="查看日期" onChange={d=>select(d)} />
        <button type="button" className="ac-cal-nav-btn" aria-label="下个日期范围"
          onClick={()=>select(calendarPeriod(anchor,mode,1),1)}><ChevronRight size={14}/></button>
        <span className="wc-period" aria-live="polite">{label}</span>
      </div>
      <div className="today-head-actions">
        <Segmented label="日历视图" value={mode}
          options={(['日','周','月'] as const).map(value=>({value,label:value}))}
          onChange={value=>onMode(value,anchor)}/>
        <button type="button" className="crm-control crm-control--ghost" disabled={readOnly} onClick={onCampaign}>活动记录</button>
      </div>
    </div>
    {mode!=='日' && !live && <div className="wc-status wc-source-warning" role="status">{status}</div>}
    <section className="wc-commitments" aria-label="CRM 与 iCloud 工作提醒">
      {!tasksLive && <p role="status" className="wc-source-warning">CRM 待办未读全，空档未知。已有内容仅供核对。</p>}
      {!remindersLive && <p role="status" className="wc-source-warning">iCloud 工作提醒未读全，外部待办冲突未知。</p>}
      {!live && <p role="status" className="wc-source-warning">工作日历未读全，空档未知。</p>}
      {customerId && <><strong>这位客户的定时承诺 · CRM · 全部未完成</strong>
        {own.length ? <div>{own.map(row)}</div> : tasksLive && <span> 未找到定时待办</span>}</>}
      {period.length ? <details open={period.length<=3}>
        <summary>当前{mode}其他 CRM 定时待办 · {period.length} 项 · 仅标到期时刻</summary>
        <div>{period.map(row)}</div>
      </details> : !customerId && tasksLive && <span>当前{mode}没有 CRM 定时待办</span>}
      {externalPeriod.length ? <details open={externalPeriod.length<=3}>
        <summary>未关联 iCloud 工作提醒 · {externalPeriod.length} 项 · 定时或全天</summary>
        <div>{externalPeriod.map(reminder=><span className="cal-commitment" key={reminder.id}>
          <time>{reminder.all_day
            ? beijingTime(reminder.due_at).slice(0,10)+' 全天'
            : !reminder.due_at?.includes('T')
              ? beijingTime(reminder.due_at)+' 全天' : beijingTime(reminder.due_at)}</time>
          <span>iCloud · {reminder.title} · 尚未关联 CRM</span>
        </span>)}</div>
      </details> : remindersLive && !customerId && <span>当前{mode}没有未关联 iCloud 工作提醒</span>}
    </section>
    <div className="wc-content">
      <div className="ac-full-cal-main">
        {mode==='日' ? <div className="today-body-pad">{dayAgenda}</div> :
          <div key={mode+days[0]} className="wc-period-grid" data-direction={direction}>
            {mode==='周'
              ? <Week days={range} anchor={anchor} onOpen={onOpen} select={select} onDay={dayMode} todayTick={todayTick}/>
              : <Month days={range} anchor={anchor} onOpen={onOpen} today={today} select={select} onDay={dayMode}/>}
          </div>}
        {mode!=='日' && live && <footer className="ac-week-summary-foot tnum">
          <span>本{mode}共 <strong>{counts.scheduled}</strong> 项日程{counts.cancelled>0 && ' · 已取消 '+counts.cancelled+' 项'}</span>
          <span>iCloud 工作日历 · 上海时间</span>
        </footer>}
      </div>
      <aside className="ac-full-cal-rail" aria-label="日历导航与议程">
        <MiniMonthCalendar selected={anchor} today={today} scheduledDays={scheduled} onSelect={d=>select(d)} />
        {mode!=='日' && <Agenda day={anchor} rows={selectedRows} live={live} onOpen={onOpen} onDay={dayMode}/>}
      </aside>
    </div>
  </section>;
}
