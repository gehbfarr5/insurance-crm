import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, entries } from 'idb-keyval';
import { req, setBearerToken } from '../../api.js';
import type { CalendarEntry } from '@insurance-crm/shared';
import {
  affectedTodayParts,
  clearTodayCache,
  hasTodayCache,
  invalidateTodayAfterWrite,
  openTodayCache,
  readTodayCache,
  saveTodayPart,
} from '../today-cache.js';

const token = 'synthetic-browser-token';
it('keeps pending tasks and meetings cached while checking the owner of a number',()=>{
  expect(affectedTodayParts('api/v1/customers/phone-review','POST')).toEqual([]);
  expect(affectedTodayParts('api/v1/customers/abc','PATCH')).toContain('tasks');
});
it('only invalidates business records after a human assistant confirmation',()=>{
  const prefix='api/v1/assistant/';
  for(const path of ['customer_brief','propose_followup','proposals/id/preview','proposals/id/reject','interpret','workflow']){
    expect(affectedTodayParts(prefix+path,'POST')).toEqual([]);
  }
  expect(affectedTodayParts(prefix+'proposals/id/confirm','POST')).toEqual(['campaigns','tasks','memos','reminders','recentWork']);
});
it('refreshes recent work only after family card creation or confirmed readback',()=>{
  for (const path of ['recognize','check']) expect(affectedTodayParts('api/v1/family-card/'+path,'POST')).toEqual([]);
  for (const path of ['commit','readback']) expect(affectedTodayParts('api/v1/family-card/'+path,'POST')).toEqual(['recentWork']);
});
it('invalidates cached views after iCloud sync, conflict resolution and delivery reconciliation',()=>{
  expect(affectedTodayParts('api/v1/sync/icloud/apply','POST')).toEqual(['reminders','tasks','recentWork']);
  expect(affectedTodayParts('api/v1/sync/conflicts/abc/resolve','POST')).toEqual(['recentWork']);
  expect(affectedTodayParts('api/v1/apple-deliveries/abc/reconcile','POST')).toContain('calendar');
  expect(affectedTodayParts('api/v1/apple-deliveries/abc/retry','POST')).toContain('reminders');
});
const now = () => new Date().toISOString();
const monday = '2026-12-07',
  tuesday = '2026-12-08',
  wednesday = '2026-12-09';
const ticket = (key = token) => openTodayCache(key, () => true);
const read = async (begin = monday, end = wednesday, key = token) =>
  readTodayCache(await ticket(key), begin, end);
const calendar = (id: string, start: string, end: string): CalendarEntry => ({
  id,
  uid: id,
  title: '合成日程 ' + id,
  description: '仅存在于加密正文',
  calendar_id: 'work',
  etag: 'v1',
  editable: true,
  start,
  end,
  location: '',
  status: 'confirmed',
  all_day: start.length === 10,
});

beforeEach(async () => {
  vi.stubGlobal('window', new EventTarget());
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  await clearTodayCache();
});

describe('device Today snapshots', () => {
  it('reopens on a new read, uses prior ranges for day and partial-week views and preserves an authoritative empty day', async () => {
    const crossMidnight = calendar('overnight', monday + 'T23:30:00+08:00', tuesday + 'T01:15:00+08:00');
    const oneDay = calendar('all-day', monday, tuesday);
    await saveTodayPart(
      await ticket(),
      'calendar',
      { items: [crossMidnight, oneDay], updatedAt: now() },
      monday,
      wednesday,
    );
    expect((await read(tuesday, wednesday)).calendar?.items.map((e) => e.id)).toEqual(['overnight']);
    const week = (await read(monday, '2026-12-14')).calendar!;
    expect(week.partial).toBe(true);
    expect(week.items.map((e) => e.id)).toEqual(['all-day', 'overnight']);
    await saveTodayPart(await ticket(), 'calendar', { items: [], updatedAt: now() }, tuesday, wednesday);
    expect((await read(tuesday, wednesday)).calendar).toMatchObject({ items: [], partial: false });
    expect((await read(monday, wednesday)).calendar?.items.map((e) => e.id)).toEqual(['all-day']);
  });

  it('bounds lifetime and never returns a different bearer’s snapshots or stores its token or plaintext entries', async () => {
    const current = await ticket();
    await saveTodayPart(
      current,
      'calendar',
      { items: [calendar('fixture', monday, tuesday)], updatedAt: now() },
      monday,
      tuesday,
    );
    expect(await hasTodayCache(token)).toBe(true);
    expect(await hasTodayCache('other-synthetic-token')).toBe(false);
    expect(await read(monday, tuesday, 'other-synthetic-token')).toEqual({});
    const stored = await entries(createStore('insurance-crm-today-v1', 'accounts'));
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(JSON.stringify(stored)).not.toContain('合成日程');
    const ancient = new Date(Date.now() - 35 * 86400000).toISOString();
    await saveTodayPart(await ticket(), 'tasks', { items: [], updatedAt: ancient }, monday, tuesday);
    expect((await read()).tasks).toBeUndefined();
  });

  it('isolates writes, leaves unrelated current data visible, blocks a pre-mutation response and clears on logout', async () => {
    const early = await ticket();
    await saveTodayPart(early, 'reminders', { items: [], updatedAt: now() }, monday, tuesday);
    await saveTodayPart(early, 'calendar', { items: [], updatedAt: now() }, monday, tuesday);
    await invalidateTodayAfterWrite(token, 'api/v1/followups/example', 'PATCH');
    await saveTodayPart(early, 'reminders', { items: [], updatedAt: now() }, monday, tuesday);
    expect((await read()).reminders).toBeUndefined();
    expect((await read()).calendar).toBeDefined();
    await saveTodayPart(await ticket(), 'reminders', { items: [], updatedAt: now() }, monday, tuesday);
    expect((await read()).reminders).toBeDefined();
    expect(affectedTodayParts('api/v1/intake/preview', 'POST')).toEqual([]);
    expect(affectedTodayParts('api/v1/intake/providers/deepseek/probe', 'POST')).toEqual([]);
    await clearTodayCache();
    await saveTodayPart(early, 'calendar', { items: [], updatedAt: now() }, monday, tuesday);
    expect(await hasTodayCache(token)).toBe(false);
    const otherTab = await ticket();
    localStorage.setItem('crm:today-session-version', 'new-session');
    await saveTodayPart(otherTab, 'calendar', { items: [], updatedAt: now() }, monday, tuesday);
    expect(await hasTodayCache(token)).toBe(false);
  });

  it('forgets only denied GET sources across reopen and defeats a late snapshot from before denial', async () => {
    setBearerToken(token);
    const old = await ticket();
    const saveEmpty = (part: 'calendar' | 'reminders' | 'memos' | 'appleNotes' | 'campaigns') =>
      saveTodayPart(old, part, { items: [], updatedAt: now() }, monday, tuesday);
    await Promise.all([
      saveEmpty('calendar'),
      saveEmpty('reminders'),
      saveEmpty('memos'),
      saveEmpty('campaigns'),
      saveEmpty('appleNotes'),
    ]);
    const restoring = await ticket();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ message: '拒绝访问' }, { status: 403 })),
    );
    await expect(req('api/v1/today?from=2026-12-07')).rejects.toMatchObject({ status: 403 });
    await saveEmpty('calendar');
    const restored = await readTodayCache(restoring, monday, tuesday);
    expect(restored.calendar).toBeUndefined();
    expect(restored.reminders).toBeUndefined();
    expect((await read()).memos).toBeDefined();
    await expect(req('api/v1/memos', { method: 'POST', body: '{}' })).rejects.toMatchObject({ status: 403 });
    expect((await read()).memos).toBeDefined();
    await expect(req('api/v1/memos')).rejects.toMatchObject({ status: 403 });
    await expect(req('api/v1/campaigns')).rejects.toMatchObject({ status: 403 });
    expect((await read()).appleNotes).toBeDefined();
    await expect(req('api/v1/apple-notes')).rejects.toMatchObject({ status: 403 });
    await saveEmpty('appleNotes');
    expect(await read()).toEqual({});
    expect(await hasTodayCache(token)).toBe(false);
  });

  it('ignores a late rejection from the prior login even when the same token signs in again', async () => {
    setBearerToken(token);
    let complete!: (r: Response) => void;
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>((resolve) => {
          complete = resolve;
        }),
    );
    const previous = req('api/v1/memos');
    await clearTodayCache();
    await saveTodayPart(await ticket(), 'memos', { items: [], updatedAt: now() }, monday, tuesday);
    complete(Response.json({ error: 'FORBIDDEN' }, { status: 403 }));
    await expect(previous).rejects.toMatchObject({ status: 403 });
    expect((await read()).memos).toBeDefined();
  });

  it('keeps the newest overlapping snapshot when read responses finish out of order', async () => {
    const older = await ticket(),
      newer = await ticket();
    await saveTodayPart(newer, 'calendar', { items: [], updatedAt: now() }, monday, tuesday);
    await saveTodayPart(
      older,
      'calendar',
      { items: [calendar('removed', monday, tuesday)], updatedAt: now() },
      monday,
      wednesday,
    );
    expect((await read(monday, tuesday)).calendar?.items).toEqual([]);
    expect((await read()).calendar?.partial).toBe(false);
  });
});
