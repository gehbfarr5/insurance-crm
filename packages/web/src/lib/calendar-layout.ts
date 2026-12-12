import type { CalendarEntry } from '@insurance-crm/shared';
import { dayOffset, eventKey } from './today-date.js';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
export const midnight = (day:string) => Date.parse(day + 'T00:00:00+08:00');
const instant = (value:string) => value.length === 10 ? midnight(value) : Date.parse(value);
const time = (minutes:number) => String(Math.floor(minutes/60)).padStart(2,'0') + ':' +
  String(Math.floor(minutes%60)).padStart(2,'0');

export type CalendarSlice = {
  key:string;
  event:CalendarEntry;
  start:number;
  end:number;
  label:string;
  continuesBefore:boolean;
  continuesAfter:boolean;
};
type Positioned = CalendarSlice & { column:number; columns:number; top:number; bottom:number };

export function shiftCalendarMonth(day:string, offset:number) {
  const date = new Date(day);
  date.setUTCMonth(date.getUTCMonth()+offset+1,0);
  return date.toISOString().slice(0,8) + String(Math.min(date.getUTCDate(),Number(day.slice(-2)))).padStart(2,'0');
}

/** Clip only the displayed interval. Opening an item always receives the original event and recurrence. */
export function calendarDays(days:string[], events:CalendarEntry[]) {
  const result = days.map(day => ({day, rows:[] as CalendarSlice[]}));
  if (!result.length) return result;
  const first = midnight(days[0]);
  const seen = new Set<string>();
  for (const event of events) {
    const start = instant(event.start);
    const end = instant(event.end);
    const key = event.calendar_id + '/' + eventKey(event);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end<=start || seen.has(key)) continue;
    seen.add(key);
    const from = Math.max(0,Math.floor((start-first)/DAY));
    const until = Math.min(days.length,Math.ceil((end-first)/DAY));
    for (let index=from; index<until; index++) {
      const dayStart = first + index*DAY;
      const begin = Math.max(0,(start-dayStart)/MINUTE);
      const finish = Math.min(1440,(end-dayStart)/MINUTE);
      const continuesBefore = start < dayStart;
      const continuesAfter = end > dayStart+DAY;
      const label = event.all_day ? '全天' : (continuesBefore ? '前日续' : time(begin)) +
        '–' + (continuesAfter ? '次日' : time(finish));
      result[index].rows.push({key,event,start:begin,end:finish,label,continuesBefore,continuesAfter});
    }
  }
  for (const {rows} of result) {
    rows.sort((a,b) => Number(a.event.status==='cancelled') - Number(b.event.status==='cancelled') ||
      Number(b.event.all_day) - Number(a.event.all_day) || a.start-b.start || b.end-a.end || a.key.localeCompare(b.key));
  }
  return result;
}

export function calendarTotals(days:ReturnType<typeof calendarDays>, month?:string) {
  const scheduled = new Set<string>();
  const cancelled = new Set<string>();
  for (const {day,rows} of days) {
    if (month && !day.startsWith(month)) continue;
    for (const row of rows) (row.event.status==='cancelled' ? cancelled : scheduled).add(row.key);
  }
  return {scheduled:scheduled.size,cancelled:cancelled.size};
}

/** Half-open intervals may reuse a column as soon as the previous appointment ends. */
export function positionCalendarEvents(rows:CalendarSlice[]) {
  const positioned:Positioned[] = [];
  let group = 0;
  let until = 0;
  let columns:number[] = [];
  const finish = () => {
    for (let i=group; i<positioned.length; i++) positioned[i].columns = columns.length;
    group = positioned.length;
    columns = [];
  };
  for (const item of rows) {
    if (item.event.all_day || item.event.status==='cancelled') continue;
    if (item.start >= until) finish();
    const available = columns.findIndex(end => end <= item.start);
    const column = available === -1 ? columns.length : available;
    columns[column] = item.end;
    until = Math.max(until,item.end);
    positioned.push({...item,column,columns:1,top:item.start/14.4,bottom:(1440-item.end)/14.4});
  }
  finish();
  return positioned;
}

export function calendarPeriod(day:string,mode:'日'|'周'|'月',step:number) {
  return mode==='月' ? shiftCalendarMonth(day,step) : dayOffset(day,mode==='周' ? 7*step : step);
}
