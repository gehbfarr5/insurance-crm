import type { CalendarEntry } from '@insurance-crm/shared';

const tz = 'Asia/Shanghai';
const dateKey = new Intl.DateTimeFormat('en-CA', {
  timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
});
const timeKey = new Intl.DateTimeFormat('zh-CN', {
  timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false,
});

export const dayKey = (value: string | Date) => dateKey.format(new Date(value));
export const dayOffset = (key: string, days: number) => {
  const date = new Date(key + 'T12:00:00+08:00');
  date.setUTCDate(date.getUTCDate() + days);
  return dayKey(date);
};
export const dayLabel = (key: string, form: Intl.DateTimeFormatOptions) =>
  new Date(key + 'T12:00:00+08:00').toLocaleDateString('zh-CN', { timeZone: tz, ...form });
export const clock = (value: string) => timeKey.format(new Date(value));
export const eventDay = (event: CalendarEntry) => event.start.length === 10 ? event.start : dayKey(event.start);
export const eventTime = (event: CalendarEntry) => {
  if (event.all_day) return '全天';
  const startDay = eventDay(event);
  const endDay = event.end.length === 10 ? event.end : dayKey(event.end);
  if (startDay === endDay) return clock(event.start) + '–' + clock(event.end);
  const nextDay = dayOffset(startDay, 1) === endDay;
  return clock(event.start) + '–' + (nextDay ? '次日 ' : endDay + ' ') + clock(event.end);
};
export const eventKey = (event: CalendarEntry) => event.id + '/' + (event.recurrence_id ?? '');

export function eventOverlaps(event: CalendarEntry, day: string) {
  if (event.all_day && event.start.length === 10 && event.end.length === 10) {
    return event.start <= day && day < event.end;
  }
  const beginning = Date.parse(day + 'T00:00:00+08:00');
  return Date.parse(event.start) < beginning + 86_400_000 && Date.parse(event.end) > beginning;
}

function eventInstant(value: string) {
  return Date.parse(value.length === 10 ? value + 'T00:00:00+08:00' : value);
}

export function defaultAgenda(events: CalendarEntry[], now: Date) {
  const upcoming = events.filter(event => event.status !== 'cancelled' && eventInstant(event.end) > now.getTime())
    .sort((a, b) => eventInstant(a.start) - eventInstant(b.start));
  const today = dayKey(now);
  const todayEvents = upcoming.filter(event => eventOverlaps(event, today));
  return { todayEvents: todayEvents.slice(0, 2), next: todayEvents.length ? undefined : upcoming[0] };
}
