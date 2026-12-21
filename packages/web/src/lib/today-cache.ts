import { clear, createStore, get, update } from 'idb-keyval';
import type { CalendarEntry, CampaignListItem, Followup, Memo, RecentWork, TodayAppleNote, WorkReminder } from '@insurance-crm/shared';

export interface TodayData {
  calendar: CalendarEntry[];
  reminders: WorkReminder[];
  tasks: Followup[];
  memos: Memo[];
  recentWork: RecentWork[];
  appleNotes: TodayAppleNote[];
  campaigns: Pick<CampaignListItem, 'id' | 'event_binding'>[];
}
export type TodayPart = keyof TodayData;
export const todayParts: TodayPart[] = ['calendar', 'reminders', 'tasks', 'memos', 'appleNotes', 'campaigns', 'recentWork'];
export const todayInvalidated = 'crm:today-invalidated';
export type SavedPart<K extends TodayPart> = { items: TodayData[K]; updatedAt: string; partial?: boolean };
export type SavedToday = { [K in TodayPart]?: SavedPart<K> };

const sessionVersionKey = 'crm:today-session-version';
export function todayCacheSession() {
  return localStorage.getItem(sessionVersionKey);
}
function denialKey(owner: string, part: TodayPart) {
  return 'crm:today-denied/' + owner + '/' + part;
}
function deniedAt(owner: string, part: TodayPart) {
  return Number(localStorage.getItem(denialKey(owner, part)));
}
const retention = 30 * 86400000;
const dayMs = 86400000;
const maxDays = 126;
const store = createStore('insurance-crm-today-v1', 'accounts');
const encoder = new TextEncoder();
interface Sealed {
  part: TodayPart;
  updatedAt: string;
  startedAt: number;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}
interface Bucket {
  slots: Record<string, Sealed>;
  versions: Partial<Record<TodayPart, number>>;
}
function emptyBucket(): Bucket {
  return { slots: {}, versions: {} };
}

let generation = 0;
let currentKeys: { token: string; keys: ReturnType<typeof deriveKeys> } | undefined;
async function deriveKeys(token: string) {
  if (!token || !globalThis.crypto?.subtle) throw new Error('此环境无法打开加密缓存');
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode('crm-today-owner/' + token));
  const owner = Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
  const material = await crypto.subtle.importKey('raw', encoder.encode(token), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode('insurance-crm-today-v1'),
      info: encoder.encode('device-cache'),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  return { owner, key };
}
function keys(token: string) {
  if (currentKeys?.token !== token) currentKeys = { token, keys: deriveKeys(token) };
  return currentKeys.keys;
}

function rangeDays(begin: string, end: string) {
  const first = Date.parse(begin),
    limit = Date.parse(end);
  if (!Number.isFinite(first) || !Number.isFinite(limit) || limit <= first || limit - first > 63 * dayMs) {
    throw new Error('无法缓存无效日期范围');
  }
  const days: string[] = [];
  for (let t = first; t < limit; t += dayMs) days.push(new Date(t).toISOString().slice(0, 10));
  return days;
}
function calendarTime(value: string) {
  return Date.parse(value.length === 10 ? value + 'T00:00:00+08:00' : value);
}
function overlaps(event: CalendarEntry, day: string) {
  const from = calendarTime(day),
    start = calendarTime(event.start),
    end = calendarTime(event.end);
  return start < from + dayMs && (end > from || (end === start && start >= from));
}
function withinRetention(slot: Sealed) {
  return Number.isFinite(Date.parse(slot.updatedAt)) && Date.now() - Date.parse(slot.updatedAt) < retention;
}
function prune(bucket: Bucket) {
  for (const [id, slot] of Object.entries(bucket.slots)) {
    if (!withinRetention(slot)) delete bucket.slots[id];
  }
  const days = Object.keys(bucket.slots).filter((id) => id.startsWith('day/'));
  days.sort((a, b) => bucket.slots[b].startedAt - bucket.slots[a].startedAt);
  for (const id of days.slice(maxDays)) delete bucket.slots[id];
}

export interface TodayCacheTicket {
  owner: string;
  key: CryptoKey;
  epoch: number;
  sessionVersion: string | null;
  startedAt: number;
  versions: Bucket['versions'];
  stored: Bucket['slots'];
  active: () => boolean;
}
export async function openTodayCache(token: string, active: () => boolean): Promise<TodayCacheTicket> {
  const sessionVersion = localStorage.getItem(sessionVersionKey);
  const epoch = generation,
    startedAt = performance.timeOrigin + performance.now();
  const { owner, key } = await keys(token);
  const bucket = (await get<Bucket>(owner, store)) ?? emptyBucket();
  return {
    owner,
    key,
    epoch,
    sessionVersion,
    startedAt,
    versions: bucket.versions,
    stored: bucket.slots,
    active,
  };
}
const validTicket = (ticket: TodayCacheTicket) =>
  generation === ticket.epoch &&
  localStorage.getItem(sessionVersionKey) === ticket.sessionVersion &&
  ticket.active();

export async function hasTodayCache(token: string) {
  if (!token) return false;
  const ticket = await openTodayCache(token, () => true);
  return (
    validTicket(ticket) &&
    Object.values(ticket.stored).some(
      (slot) => withinRetention(slot) && slot.startedAt > deniedAt(ticket.owner, slot.part),
    )
  );
}

export async function readTodayCache(
  ticket: TodayCacheTicket,
  begin: string,
  end: string,
): Promise<SavedToday> {
  if (!validTicket(ticket)) return {};
  const days = rangeDays(begin, end);
  const daySlots = days.map((day) => 'day/' + day);
  const result: SavedToday = {};
  const rows = await Promise.all(
    [...daySlots, 'reminders', 'tasks', 'memos', 'appleNotes', 'campaigns', 'recentWork'].map(async (id) => {
      const slot = ticket.stored[id];
      if (!slot || !withinRetention(slot)) return undefined;
      const plain = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: slot.iv,
          additionalData: encoder.encode(id),
        },
        ticket.key,
        slot.data,
      );
      return { id, slot, items: JSON.parse(new TextDecoder().decode(plain)) };
    }),
  );
  const events = new Map<string, { event: CalendarEntry; startedAt: number }>();
  const seenDays: { day: string; startedAt: number; ids: Set<string> }[] = [];
  const times: string[] = [];
  for (const row of rows) {
    if (!row || row.slot.startedAt <= deniedAt(ticket.owner, row.slot.part)) continue;
    if (row.slot.part === 'calendar') {
      times.push(row.slot.updatedAt);
      const ids = new Set<string>();
      for (const event of row.items as CalendarEntry[]) {
        const id = JSON.stringify([event.id, event.recurrence_id ?? '']);
        ids.add(id);
        if ((events.get(id)?.startedAt ?? 0) <= row.slot.startedAt) {
          events.set(id, { event, startedAt: row.slot.startedAt });
        }
      }
      seenDays.push({ day: row.id.slice('day/'.length), startedAt: row.slot.startedAt, ids });
    } else {
      result[row.slot.part] = { updatedAt: row.slot.updatedAt, items: row.items };
    }
  }
  if (times.length) {
    // A newer refresh of one day may have removed or moved a multi-day event.
    const items = [...events]
      .filter(
        ([id, { event, startedAt }]) =>
          !seenDays.some((day) => day.startedAt > startedAt && !day.ids.has(id) && overlaps(event, day.day)),
      )
      .map(([, { event }]) => event);
    result.calendar = {
      items: items.sort((a, b) => a.start.localeCompare(b.start)),
      updatedAt: times.sort()[0],
      partial: times.length !== days.length,
    };
  }
  return validTicket(ticket) ? result : {};
}

function slotItems<K extends TodayPart>(
  part: K,
  items: TodayData[K],
  begin: string,
  end: string,
): [string, unknown[]][] {
  if (part !== 'calendar') return [[part, items]];
  return rangeDays(begin, end).map((day) => [
    'day/' + day,
    (items as CalendarEntry[]).filter((event) => overlaps(event, day)),
  ]);
}
export async function saveTodayPart<K extends TodayPart>(
  ticket: TodayCacheTicket,
  part: K,
  value: SavedPart<K>,
  begin: string,
  end: string,
) {
  if (!validTicket(ticket)) return;
  const sealed = await Promise.all(
    slotItems(part, value.items, begin, end).map(async ([id, items]) => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(id) },
        ticket.key,
        encoder.encode(JSON.stringify(items)),
      );
      return [id, { part, data, iv, updatedAt: value.updatedAt, startedAt: ticket.startedAt }] as const;
    }),
  );
  if (!validTicket(ticket)) return;
  await update<Bucket>(
    ticket.owner,
    (existing) => {
      const bucket = existing ?? emptyBucket();
      if (
        !validTicket(ticket) ||
        ticket.startedAt <= deniedAt(ticket.owner, part) ||
        bucket.versions[part] !== ticket.versions[part] ||
        (bucket.versions[part] ?? 0) > ticket.startedAt
      )
        return bucket;
      for (const [id, slot] of sealed) {
        if (!bucket.slots[id] || bucket.slots[id].startedAt <= ticket.startedAt) bucket.slots[id] = slot;
      }
      prune(bucket);
      return bucket;
    },
    store,
  );
}

export async function clearTodayCache() {
  generation++;
  localStorage.setItem(sessionVersionKey, crypto.randomUUID());
  currentKeys = undefined;
  await clear(store);
}

export function affectedTodayParts(path: string, method: string): TodayPart[] {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) return [];
  const route = path.split('?')[0].split('api/v1/')[1] ?? '';
  if (route === 'customers/phone-review') return [];
  if (/^family-card\/(commit|readback)$/.test(route)) return ['recentWork'];
  if (/^assistant\/proposals\/[^/]+\/confirm$/.test(route)) return ['campaigns', 'tasks', 'memos', 'reminders', 'recentWork'];
  if (/^intake\/(confirm|[^/]+\/reconcile)$/.test(route)) return todayParts;
  if (/^apple-deliveries\/[^/]+\/(reconcile|retry)$/.test(route)) return todayParts;
  if (/^sync\/reminders\/(sync|shortcut-ack)$/.test(route)) return ['reminders', 'tasks', 'recentWork'];
  if (route === 'sync/icloud/apply') return ['reminders', 'tasks', 'recentWork'];
  if (/^sync\/conflicts\/[^/]+\/resolve$/.test(route)) return ['recentWork'];
  if (route === 'screenings') return ['recentWork'];
  if (/^memos(?:\/|$)/.test(route)) return ['memos', 'recentWork'];
  if (/^followups(?:\/|$)/.test(route)) return ['tasks', 'reminders', 'recentWork'];
  if (/^campaigns(?:\/|$)/.test(route)) return ['campaigns', 'tasks', 'recentWork'];
  if (
    /^(customers(?:\/|$)|interactions\/|staging\/[^/]+\/commit)/.test(route) &&
    !route.endsWith('/preview')
  ) {
    return ['campaigns', 'tasks', 'memos', 'reminders', 'recentWork'];
  }
  return [];
}
function notifyInvalidation() {
  localStorage.setItem(todayInvalidated, crypto.randomUUID());
  window.dispatchEvent(new Event(todayInvalidated));
}

async function discardParts(owner: string, parts: TodayPart[], current: () => boolean) {
  let removed = false;
  await update<Bucket>(
    owner,
    (existing) => {
      const bucket = existing ?? emptyBucket();
      if (!current()) return bucket;
      const version = performance.timeOrigin + performance.now();
      for (const part of parts) bucket.versions[part] = version;
      for (const [id, slot] of Object.entries(bucket.slots)) {
        if (parts.includes(slot.part)) {
          delete bucket.slots[id];
          removed = true;
        }
      }
      return bucket;
    },
    store,
  );
  return removed;
}
export async function invalidateTodayAfterWrite(token: string, path: string, method: string) {
  const parts = affectedTodayParts(path, method);
  if (!parts.length || !token) return;
  const session = todayCacheSession();
  const { owner } = await keys(token);
  if (session !== todayCacheSession()) return;
  await discardParts(owner, parts, () => session === todayCacheSession());
  if (session === todayCacheSession()) notifyInvalidation();
}

const readParts: Record<string, TodayPart[]> = {
  today: ['calendar', 'reminders'],
  memos: ['memos'],
  'recent-work': ['recentWork'],
  'apple-notes': ['appleNotes'],
  followups: ['tasks'],
  campaigns: ['campaigns'],
};
export async function discardForbiddenTodayRead(
  token: string,
  session: string | null,
  path: string,
  method: string,
) {
  const route = path.split('?')[0].split('api/v1/')[1];
  if (method.toUpperCase() !== 'GET' || !Object.hasOwn(readParts, route) || !token) return;
  const current = () => session === todayCacheSession();
  const { owner } = await keys(token);
  if (!current()) return;
  const parts = readParts[route];
  const firstDenial = parts.some((part) => !deniedAt(owner, part));
  const now = String(performance.timeOrigin + performance.now());
  // Write the denial before touching IndexedDB so an already-started disk read cannot replay revoked rows.
  for (const part of parts) localStorage.setItem(denialKey(owner, part), now);
  let removed = false;
  try {
    removed = await discardParts(owner, parts, current);
  } finally {
    // Refresh other open views once, without reissuing a GET on each repeated 403.
    if (current() && (firstDenial || removed)) notifyInvalidation();
  }
}
