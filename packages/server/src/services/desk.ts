import {
  type CallFilter,
  CALL_FILTERS,
  DESK_SORT_FIELDS,
  FOLLOWUP_VIEWS,
  type FollowupView,
  type Customer,
  type CallStats,
  type DeskCustomer,
  type DeskResponse,
  type DeskSortField,
  EMPTY_CALL_STATS,
  ageFromBirthday,
} from '@insurance-crm/shared';
import { createHash } from 'node:crypto';
import type { CrmStore } from './store.js';

export interface DeskQuery {
  query?: string;
  gender?: string;
  min_age?: number;
  max_age?: number;
  min_premium?: number;
  max_premium?: number;
  address_query?: string;
  call_filter?: string;
  view?: string;
  sort_by?: string;
  sort_dir?: string;
  limit?: number;
  offset?: number;
}

export type DeskCandidate = Pick<Customer,
  'id' | 'name' | 'primary_phone' | 'address' | 'manual_summary' | 'gender' |
  'birthday' | 'age_override' | 'total_premium' | 'visit_priority' | 'next_followup_at'>;

/** All reads for one result (including page details) use the same database snapshot. */
export interface DeskReader {
  candidates(query: DeskQuery, now: Date): Promise<DeskCandidate[]>;
  activeIds(ids: string[]): Promise<string[]>;
  callStats(ids: string[]): Promise<Map<string, CallStats>>;
  customersById(ids: string[]): Promise<Map<string, Customer & { id_no: string | null }>>;
}

const DAY_MS = 86_400_000;

function matchesView(c: DeskCandidate, view: FollowupView, startOfToday: number, startOfTomorrow: number): boolean {
  if (view === 'all') return true;
  if (view === 'priority') return c.visit_priority === 'high';
  if (!c.next_followup_at) return false;
  const ts = Date.parse(c.next_followup_at);
  if (Number.isNaN(ts)) return false;
  if (view === 'today') return ts >= startOfToday && ts < startOfTomorrow;
  if (view === 'overdue') return ts < startOfToday;
  return true;
}

/**
 * Outbound-call desk query: multi-dimension filtering (gender / age / premium / address /
 * call history / followup view) with call-count aggregation and plaintext ID for the authenticated advisor.
 */
async function matchingRows(reader: DeskReader, q: DeskQuery, nowDate: Date) {
  const callFilter: CallFilter = (CALL_FILTERS as readonly string[]).includes(q.call_filter ?? '')
    ? (q.call_filter as CallFilter)
    : 'all';
  const view: FollowupView = (FOLLOWUP_VIEWS as readonly string[]).includes(q.view ?? '')
    ? (q.view as FollowupView)
    : 'all';
  const sortBy: DeskSortField = (DESK_SORT_FIELDS as readonly string[]).includes(q.sort_by ?? '')
    ? (q.sort_by as DeskSortField)
    : 'premium';
  const dir = q.sort_dir === 'asc' ? 1 : -1;
  const now = nowDate.getTime();
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const startOfTomorrow = startOfToday + DAY_MS;

  const all = await reader.candidates(q, nowDate);

  const text = q.query?.trim().toLowerCase();
  const textDigits = q.query?.replace(/\D/g, '') ?? '';
  const addr = q.address_query?.trim().toLowerCase();

  const candidates = all
    .map((c) => ({
      customer: c,
      age: ageFromBirthday(c.birthday, c.age_override, nowDate),
    }))
    .filter(({ customer: c, age }) => {
      if (text) {
        const hay = [c.name, c.primary_phone, c.address, c.manual_summary].filter(Boolean).join(' ').toLowerCase();
        const phoneHit = textDigits.length >= 4 && (c.primary_phone ?? '').includes(textDigits);
        if (!hay.includes(text) && !phoneHit) return false;
      }
      if (q.gender === '男' || q.gender === '女') {
        if (c.gender !== q.gender) return false;
      }
      if (q.min_age != null || q.max_age != null) {
        if (age == null) return false;
        if (q.min_age != null && age < q.min_age) return false;
        if (q.max_age != null && age > q.max_age) return false;
      }
      const premium = c.total_premium ?? 0;
      if (q.min_premium != null && premium < q.min_premium) return false;
      if (q.max_premium != null && premium > q.max_premium) return false;
      if (addr && !(c.address ?? '').toLowerCase().includes(addr)) return false;
      return true;
    });
  const needsCalls = callFilter !== 'all' || sortBy === 'call_count' || sortBy === 'last_call_at';
  const stats = needsCalls ? await reader.callStats(candidates.map(r => r.customer.id)) : undefined;
  const baseRows = candidates
    .map(r => ({ ...r, stats: stats?.get(r.customer.id) ?? EMPTY_CALL_STATS }))
    .filter(({ stats: s }) => {
      switch (callFilter) {
        case 'never_called':
          return s.call_count === 0;
        case 'exclude_7d':
          return !s.last_call_at || now - Date.parse(s.last_call_at) > 7 * DAY_MS;
        case 'exclude_rejected':
          return !s.ever_rejected;
        case 'invited':
          return s.ever_invited;
        default:
          return true;
      }
    });

  const view_counts: Record<FollowupView, number> = {
    all: baseRows.length,
    today: 0,
    overdue: 0,
    priority: 0,
  };
  for (const r of baseRows) {
    if (matchesView(r.customer, 'today', startOfToday, startOfTomorrow)) view_counts.today += 1;
    if (matchesView(r.customer, 'overdue', startOfToday, startOfTomorrow)) view_counts.overdue += 1;
    if (matchesView(r.customer, 'priority', startOfToday, startOfTomorrow)) view_counts.priority += 1;
  }

  const rows =
    view === 'all'
      ? baseRows
      : baseRows.filter((r) => matchesView(r.customer, view, startOfToday, startOfTomorrow));

  const sortValue = (r: (typeof rows)[number]): number | null => {
    switch (sortBy) {
      case 'age':
        return r.age;
      case 'call_count':
        return r.stats.call_count;
      case 'last_call_at':
        return r.stats.last_call_at ? Date.parse(r.stats.last_call_at) : null;
      default:
        return r.customer.total_premium;
    }
  };

  rows.sort((a, b) => {
    const va = sortValue(a);
    const vb = sortValue(b);
    if (va == null && vb == null) {
      // fall through to tie-breakers
    } else if (va == null) {
      return 1;
    } else if (vb == null) {
      return -1;
    } else if (va !== vb) {
      return (va - vb) * dir;
    }
    const pa = a.customer.total_premium ?? -1;
    const pb = b.customer.total_premium ?? -1;
    if (pa !== pb) return pb - pa;
    return a.customer.name.localeCompare(b.customer.name, 'zh-CN') || a.customer.id.localeCompare(b.customer.id);
  });

  return { rows, view_counts, stats };
}

function selectionKey(ids: string[]) {
  return createHash('sha256').update(ids.join('\n')).digest('hex');
}

export async function deskSelection(store: CrmStore, query: DeskQuery) {
  return store.withDeskSnapshot(async reader => {
    const { rows } = await matchingRows(reader, query, new Date());
    const ids = rows.map(row => row.customer.id);
    return { ids, key: selectionKey(ids) };
  });
}

async function renderPage(reader: DeskReader, ids: string[], offset: number, limit: number,
  now: Date, knownStats?: Map<string, CallStats>) {
  const page = ids.slice(offset, offset + limit);
  const customers = await reader.customersById(page);
  const stats = knownStats ?? await reader.callStats(page);
  const items: DeskCustomer[] = page.map(id => {
    const c = customers.get(id);
    if (!c) throw new Error('Customer missing from screening snapshot');
    return { ...c, ...(stats.get(id) ?? EMPTY_CALL_STATS), age: ageFromBirthday(c.birthday, c.age_override, now) };
  });
  return { items, total: ids.length, limit, offset };
}

export async function queryDesk(store: CrmStore, q: DeskQuery): Promise<DeskResponse> {
  const limit = Math.min(Math.max(Number.isFinite(q.limit) ? Math.trunc(q.limit!) : 50, 1), 200);
  const offset = Math.max(Number.isFinite(q.offset) ? Math.trunc(q.offset!) : 0, 0);
  return store.withDeskSnapshot(async reader => {
    const now = new Date();
    const { rows, view_counts, stats } = await matchingRows(reader, q, now);
    const ids = rows.map(row => row.customer.id);
    return { ...await renderPage(reader, ids, offset, limit, now, stats), view_counts, selection_key: selectionKey(ids) };
  });
}

/** A saved screening keeps the original members and their order; archived customers stay hidden. */
export async function querySavedDesk(store: CrmStore, ids: string[], offset: number, limit: number): Promise<DeskResponse> {
  return store.withDeskSnapshot(async reader => {
    const active = new Set(await reader.activeIds(ids));
    return renderPage(reader, ids.filter(id => active.has(id)), offset, limit, new Date());
  });
}
