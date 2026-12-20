import { type CalendarEntry } from '@insurance-crm/shared';
import { describe, expect, it } from 'vitest';
import { todayScreeningToDeskFilters, toDeskParams } from '../desk-filters.js';
import { defaultAgenda, eventOverlaps, eventTime } from '../today-date.js';

function event(id: string, start: string, end: string, overrides?: Partial<CalendarEntry>): CalendarEntry {
  return {
    id, calendar_id: 'calendar-fixture', uid: id, etag: null, title: id,
    description: '', start, end, all_day: false, location: '', status: 'confirmed', editable: false, ...overrides,
  };
}
const now = new Date('2026-12-03T14:00:00+08:00');
const afternoon = event('afternoon', '2026-12-03T15:00:00+08:00', '2026-12-03T16:00:00+08:00');
const tomorrow = event('tomorrow', '2026-12-04T10:00:00+08:00', '2026-12-04T11:00:00+08:00');
const earlier = event('earlier', '2026-12-03T09:00:00+08:00', '2026-12-03T10:00:00+08:00');

describe('Today default agenda', () => {
  it('shows upcoming or ongoing appointments today first and keeps a selected day truthful', () => {
    const ongoing = event('ongoing', '2026-12-03T13:00:00+08:00', '2026-12-03T14:30:00+08:00');
    expect(defaultAgenda([tomorrow, afternoon, earlier, ongoing], now)).toEqual({
      todayEvents: [ongoing, afternoon], next: undefined,
    });
    expect(eventOverlaps(earlier, '2026-12-03')).toBe(true);
  });
  it('shows the nearest future appointment when there is no remaining appointment today', () => {
    expect(defaultAgenda([earlier, { ...afternoon, status: 'cancelled' }, tomorrow], now)).toEqual({
      todayEvents: [], next: tomorrow,
    });
  });
  it('keeps an all-day appointment on its local date with an exclusive end', () => {
    const allDay = event('all-day', '2026-12-03', '2026-12-04', { all_day: true });
    expect(defaultAgenda([tomorrow, allDay], now).todayEvents).toEqual([allDay]);
    expect(eventOverlaps(allDay, '2026-12-04')).toBe(false);
  });
  it('labels a meeting that crosses midnight instead of implying it ends on the same day', () => {
    const overnight = event('overnight', '2026-12-18T23:00:00+08:00', '2026-12-19T01:30:00+08:00');
    expect(eventTime(overnight)).toBe('23:00–次日 01:30');
    const multiDay = event('multi-day', '2026-12-18T23:00:00+08:00', '2026-12-20T01:30:00+08:00');
    expect(eventTime(multiDay)).toBe('23:00–2026-12-20 01:30');
  });
  it('uses exactly the same customer conditions when opening the existing desk', () => {
    const filters = {
      address_query: '白云', gender: '女', min_age: 45, max_age: 60,
      min_premium: 52100, max_premium: 120050, call_filter: 'exclude_7d',
    } as const;
    expect(toDeskParams(todayScreeningToDeskFilters(filters), 0, 50)).toMatchObject({
      ...filters, sort_by: 'premium', sort_dir: 'desc', offset: 0, limit: 50,
    });
  });
});
