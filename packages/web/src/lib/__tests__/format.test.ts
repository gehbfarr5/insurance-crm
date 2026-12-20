import { describe, expect, it } from 'vitest';
import { fmtLocalDateInput, followupUrgency, localDateInputToIso, relTime } from '../format.js';

describe('format helpers', () => {
  it('formats relTime by local calendar day and time', () => {
    const now = new Date('2026-11-28T10:00:00+08:00');
    const sameDay = '2026-11-28T09:42:00+08:00';
    const yesterdayLessThan24h = '2026-11-27T18:05:00+08:00';
    const yesterdayLateNight = '2026-11-27T23:59:00+08:00';
    const justAfterMidnight = new Date('2026-11-28T00:01:00+08:00');
    const earlierThisYear = '2026-11-25T14:20:00+08:00';
    const crossYear = '2025-12-20T16:10:00+08:00';

    expect(relTime(sameDay, now)).toBe('今天 09:42');
    expect(relTime(yesterdayLessThan24h, now)).toBe('昨天 18:05');
    expect(relTime(yesterdayLateNight, justAfterMidnight)).toBe('昨天 23:59');
    expect(relTime(earlierThisYear, now)).toBe('11-25 14:20');
    expect(relTime(crossYear, now)).toBe('2025-12-20');
    expect(relTime(null, now)).toBe('');
    expect(relTime(undefined, now)).toBe('');
    expect(relTime('not-a-date', now)).toBe('');
  });

  it('round-trips local date input and ISO timestamp', () => {
    const iso = localDateInputToIso('2026-11-28');
    expect(iso).not.toBeNull();
    expect(fmtLocalDateInput(iso)).toBe('2026-11-28');
    expect(localDateInputToIso('')).toBeNull();
    expect(fmtLocalDateInput(null)).toBe('');
    expect(fmtLocalDateInput('2026-11-28')).toBe('2026-11-28');
  });

  it('classifies followupUrgency accurately against local day boundaries', () => {
    const now = new Date('2026-11-28T10:00:00+08:00');
    const overdue = '2026-11-27T23:59:59+08:00';
    const todayEarly = '2026-11-28T00:00:00+08:00';
    const todayLate = '2026-11-28T23:59:00+08:00';
    const upcoming = '2026-11-29T00:00:00+08:00';

    expect(relTime('2026-11-27T15:05:00Z', now)).toBe('昨天 23:05');
    expect(followupUrgency('2026-11-27T15:05:00Z', now)).toBe('overdue');

    expect(followupUrgency(overdue, now)).toBe('overdue');
    expect(followupUrgency(todayEarly, now)).toBe('today');
    expect(followupUrgency(todayLate, now)).toBe('today');
    expect(followupUrgency(upcoming, now)).toBe('upcoming');
    expect(followupUrgency(null, now)).toBeNull();
  });
});
