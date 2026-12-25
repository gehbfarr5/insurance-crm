import {
  type CallFilter,
  CALL_FILTERS, normalizePhone,
  DESK_SORT_FIELDS,
  FOLLOWUP_VIEWS,
  type FollowupView,
  type CampaignMember,
  type Customer,
  type CallStats,
  type DeskCustomer,
  type DeskResponse,
  type DeskSortField,
  EMPTY_CALL_STATS,
  ageFromBirthday,
} from '@insurance-crm/shared';
import { z } from 'zod';
import { type ContactRange, type CustomerFacts, byProfile, DAY_MS, memberships, windows, selectionKey, nextAction } from './desk-facts.js';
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
  contact_from?: string;
  contact_through?: string;
  tags?: string[];
  sort_by?: string;
  sort_dir?: string;
  limit?: number;
  offset?: number;
}

export type DeskCandidate = Pick<Customer,
  'id' | 'version' | 'name' | 'primary_phone' | 'address' | 'manual_summary' | 'gender' |
  'birthday' | 'tags' | 'rapport_tag' | 'age_override' | 'total_premium' | 'visit_priority' | 'next_followup_at'> & {rowRevision:string};

/** All reads for one result (including page details) use the same database snapshot. */
export interface DeskReader {
  candidates(query: DeskQuery, now: Date, includePhone?: boolean): Promise<DeskCandidate[]>;
  phoneMark(customer: Pick<Customer, 'id' | 'primary_phone'>): string;
  facts(ids: string[], now: Date, range?: ContactRange): Promise<Map<string, CustomerFacts>>;
  activeIds(ids: string[]): Promise<string[]>;
  callStats(ids: string[]): Promise<Map<string, CallStats>>;
  customersById(ids: string[]): Promise<Map<string, Customer & { id_no: string | null }>>;
}

const contactDay = z.string().date().refine(value => value >= '0001-01-01').optional();
const contactDates = z.object({contact_from:contactDay,contact_through:contactDay})
  .refine(q => !q.contact_from || !q.contact_through || q.contact_from <= q.contact_through, '联系开始日期不能晚于结束日期');

function contactRange(query: DeskQuery): ContactRange | undefined {
  if (query.view !== 'contacted') return;
  const {contact_from,contact_through} = contactDates.parse(query);
  if (!contact_from && !contact_through) return;
  return {
    start: contact_from ? Date.parse(contact_from+'T00:00:00+08:00') : undefined,
    endExclusive: contact_through ? Date.parse(contact_through+'T00:00:00+08:00') + DAY_MS : undefined,
  };
}

/**
 * Outbound-call desk query: multi-dimension filtering (gender / age / premium / address /
 * call history / followup view) with call-count aggregation and plaintext ID for the authenticated advisor.
 */
async function matchingRows(reader: DeskReader, q: DeskQuery, nowDate: Date, includePhone = false) {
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
  const business = windows(nowDate);
  const range = contactRange(q);

  const all = await reader.candidates(q, nowDate, includePhone);

  const text = q.query?.trim().toLowerCase();
  const textDigits = normalizePhone(q.query);
  const addr = q.address_query?.trim().toLowerCase();

  const candidates = all
    .map((c) => ({
      customer: c,
      age: ageFromBirthday(c.birthday, c.age_override, nowDate),
    }))
    .filter(({ customer: c, age }) => {
      if (text) {
        const hay = [c.name, c.primary_phone, c.address, c.manual_summary].filter(Boolean).join(' ').toLowerCase();
        const phoneHit = textDigits.length >= 4 && normalizePhone(c.primary_phone).includes(textDigits);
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
      if (q.tags?.length && !q.tags.every(tag => c.tags.includes(tag))) return false;
      if (addr && !(c.address ?? '').toLowerCase().includes(addr)) return false;
      return true;
    });
  const needsCalls = callFilter !== 'all' || sortBy === 'call_count' || sortBy === 'last_call_at';
  const stats = needsCalls ? await reader.callStats(candidates.map(r => r.customer.id)) : undefined;
  const baseRows = candidates
    .map(r => ({ ...r, stats: stats?.get(r.customer.id) ?? EMPTY_CALL_STATS }))
    .filter(({ customer: c, stats: s }) => {
      switch (callFilter) {
        case 'never_called':
          return s.call_count === 0;
        case 'exclude_7d':
          return !s.last_call_at || now - Date.parse(s.last_call_at) > 7 * DAY_MS;
        case 'exclude_rejected':
          return !s.ever_rejected;
        case 'invited':
          return s.ever_invited;
        case 'no_answer_2plus':
          return (s.consecutive_no_answer ?? 0) >= 2;
        case 'wechat_only':
          return c.tags.some(t => t.trim() === '仅微信');
        default:
          return true;
      }
    });

  const facts = await reader.facts(baseRows.map(row => row.customer.id),nowDate,range);
  const view_counts = Object.fromEntries(FOLLOWUP_VIEWS.map(v => [v,0])) as Record<FollowupView,number>;
  const rows = baseRows.filter(({customer}) => {
    const flags = memberships(customer,facts.get(customer.id),business);
    if (range) flags.contacted = !!facts.get(customer.id)?.contactedInRange;
    for (const v of FOLLOWUP_VIEWS) if (flags[v]) view_counts[v]++;
    return flags[view];
  });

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
    return byProfile(a.customer,b.customer);
  });

  return { rows, view_counts, stats, facts };
}

/** Filter on the same candidates and age calculation as Desk before applying any limit. */
export async function campaignSelection(
  reader: DeskReader, params: import('./store.js').FilterCandidatesParams, members: CampaignMember[],
) {
  const {rows} = await matchingRows(reader, params, new Date());
  const selected = new Map<string,CampaignMember>();
  for (const m of [...members].sort((a,b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))) {
    if (params.campaign_id && m.campaign_id !== params.campaign_id) continue;
    if (params.stage && m.stage !== params.stage) continue;
    if (!selected.has(m.customer_id)) selected.set(m.customer_id, m);
  }
  const ids = rows.filter(({customer:c}) => {
    if (params.exclude_paused && c.rapport_tag === 'paused') return false;
    if (params.gender && c.gender !== params.gender) return false;
    return !params.stage || selected.has(c.id);
  }).map(row => row.customer.id);
  const offset = Math.max(0, Math.trunc(params.offset ?? 0));
  const limit = Math.min(500,Math.max(1,Math.trunc(params.limit ?? 50)));
  const page = ids.slice(offset,offset+limit);
  return { page, selected };
}

function screeningRows(reader: DeskReader, rows: Array<{customer:DeskCandidate}>) {
  return rows.map(({customer}) => ({
    id:customer.id, version:customer.version, phoneMark:reader.phoneMark(customer),
  }));
}

export async function deskSelection(store: CrmStore, query: DeskQuery) {
  return store.withDeskSnapshot(async reader => {
    const { rows } = await matchingRows(reader, query, new Date(), true);
    const selected = screeningRows(reader, rows);
    return { ids:selected.map(c=>c.id), key:selectionKey(selected), phoneMarks:selected.map(c=>c.phoneMark),
      rowRevisions:rows.map(row=>row.customer.rowRevision) };
  });
}

async function renderPage(reader: DeskReader, ids: string[], offset: number, limit: number,
  now: Date, knownStats?: Map<string, CallStats>, knownFacts?: Map<string,CustomerFacts>) {
  const page = ids.slice(offset, offset + limit);
  const customers = await reader.customersById(page);
  const stats = knownStats ?? await reader.callStats(page);
  const facts = knownFacts ?? await reader.facts(page,now);
  const items: DeskCustomer[] = page.map(id => {
    const c = customers.get(id);
    if (!c) throw new Error('Customer missing from screening snapshot');
    const f = facts.get(id);
    return { ...c, ...(stats.get(id) ?? EMPTY_CALL_STATS),
      last_contact_at: f?.lastContactAt ?? null,
      last_wechat_at: f?.lastWechatAt ?? null,
      wechat_count: f?.wechatCount ?? 0,
      next_action_at: nextAction(f?.open ?? []), age: ageFromBirthday(c.birthday, c.age_override, now) };
  });
  return { items, total: ids.length, limit, offset };
}

export async function queryDesk(store: CrmStore, q: DeskQuery): Promise<DeskResponse> {
  const limit = Math.min(Math.max(Number.isFinite(q.limit) ? Math.trunc(q.limit!) : 50, 1), 200);
  const offset = Math.max(Number.isFinite(q.offset) ? Math.trunc(q.offset!) : 0, 0);
  return store.withDeskSnapshot(async reader => {
    const now = new Date();
    const { rows, view_counts, stats, facts } = await matchingRows(reader, q, now, true);
    const ids = rows.map(row => row.customer.id);
    return { ...await renderPage(reader, ids, offset, limit, now, stats,facts), as_of:now.toISOString(), view_counts, selection_key: selectionKey(screeningRows(reader, rows)) };
  });
}

/** Legacy clients page over active people. The new desk pages over original positions, including gaps. */
export async function querySavedDesk(store: CrmStore, ids: string[], offset: number, limit: number,
  options: {phoneMarks?: string[] | null; originalPage?: boolean} = {}): Promise<DeskResponse> {
  return store.withDeskSnapshot(async reader => {
    const active = new Set(await reader.activeIds(ids));
    const positions = new Map(ids.map((id,i) => [id,i + 1]));
    const available = ids.filter(id => active.has(id));
    const pageIds = options.originalPage
      ? ids.slice(offset,offset+limit).filter(id => active.has(id))
      : available.slice(offset,offset+limit);
    const page = await renderPage(reader, pageIds, 0, limit, new Date());
    const marks = options.phoneMarks?.length === ids.length ? options.phoneMarks : null;
    return { ...page, offset, total:available.length, original_page:options.originalPage,
      original_total:ids.length, unavailable_count:ids.length - available.length,
      unavailable_positions: ids.flatMap((id,i) => active.has(id) ? [] : [i+1]),
      items:page.items.map((c): DeskCustomer => {
        const position = positions.get(c.id)!;
        const mark = marks?.[position - 1];
        return { ...c, original_position:position,
          phone_review: !mark ? 'unknown' : mark !== reader.phoneMark(c) ? 'changed' : undefined };
      }) };
  });
}
