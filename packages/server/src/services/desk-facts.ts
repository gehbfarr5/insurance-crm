import { businessDay, isFutureCall, EMPTY_CALL_STATS, type CallStats, type Customer, type Followup, type FollowupView } from '@insurance-crm/shared';
import { createHash } from 'node:crypto';

type Touch = { channel: string; outcome: string; record_kind?: string | null };
type Due = Pick<Followup, 'status' | 'action_type' | 'due_at'>;
type Profile = Pick<Customer,'id' | 'name' | 'total_premium'> & { visit_priority: string | null };

export interface ContactRange {
  start?: number;
  endExclusive?: number;
}
export interface CustomerFacts {
  contactedInRange?: boolean;
  lastContactAt: string | null;
  lastWechatAt: string | null;
  wechatCount: number;
  called: boolean;
  orphan: boolean;
  open: Due[];
}
export const DAY_MS = 86_400_000;
export function effectiveContact(row: Touch) {
  if (row.record_kind || !['phone','wechat','in_person_visit','policy_review'].includes(row.channel)) return false;
  // Sending an invitation by itself doesn't establish a two-way WeChat conversation.
  return ['connected','rejected','followed_up'].includes(row.outcome) ||
    (row.channel !== 'wechat' && row.outcome === 'invited');
}

/** Invitations describe customers. Extra events never add calls, acceptances or attendance. */
export function includeInvitations(stats: Map<string,CallStats>, invited: Iterable<string>) {
  for (const id of invited) stats.set(id, {...(stats.get(id) ?? EMPTY_CALL_STATS), ever_invited:true});
  return stats;
}

export function factFor(map: Map<string,CustomerFacts>, id: string) {
  let row = map.get(id);
  if (!row) {
    row = {lastContactAt: null, lastWechatAt: null, wechatCount: 0, called:false, orphan:false, open:[]};
    map.set(id, row);
  }
  return row;
}

export function memoryFacts(
  calls: (Touch & { customer_id: string; occurred_at: string })[],
  policies: {customer_id: string; is_orphan_policy: boolean}[],
  tasks: (Due & {customer_id:string})[],
  now: Date,
  range?: ContactRange,
) {
  const facts = new Map<string,CustomerFacts>();
  for (const c of calls) {
    const time = Date.parse(c.occurred_at);
    // Keep a recorded attempt out of "never called" even if the device
    // clock runs ahead. Effective contact still requires an elapsed time.
    const f = factFor(facts,c.customer_id);
    if (c.channel === 'phone' && !isFutureCall(c.occurred_at,now)) f.called = true;
    if (c.channel === 'wechat' && !c.record_kind && Number.isFinite(time) && time <= now.getTime()) {
      f.wechatCount += 1;
      if (!f.lastWechatAt || time > Date.parse(f.lastWechatAt)) f.lastWechatAt = new Date(time).toISOString();
    }
    if (!Number.isFinite(time) || time > now.getTime() || !effectiveContact(c)) continue;
    if (!f.lastContactAt || time > Date.parse(f.lastContactAt)) f.lastContactAt = new Date(time).toISOString();
    if (range && time >= (range.start ?? -Infinity) && time < (range.endExclusive ?? Infinity)) {
      f.contactedInRange = true;
    }
  }
  for (const p of policies) if (p.is_orphan_policy) factFor(facts,p.customer_id).orphan = true;
  for (const task of tasks) {
    if (task.status === 'open' && task.due_at) {
      factFor(facts,task.customer_id).open.push({due_at:task.due_at, action_type:task.action_type, status:'open'});
    }
  }
  return facts;
}

function dueTime(due: string) {
  return Date.parse(due.length === 10 ? due + 'T00:00:00+08:00' : due);
}
export function nextAction(tasks: Due[]) {
  let first: string | null = null;
  let next = Infinity;
  for (const t of tasks) {
    if (t.status !== 'open' || !t.due_at) continue;
    const time = dueTime(t.due_at);
    if (time < next) {
      next = time;
      first = t.due_at;
    }
  }
  return first;
}
export function windows(now: Date) {
  const date = businessDay(now);
  const today = Date.parse(date + 'T00:00:00+08:00');
  const monday = today - ((new Date(date).getUTCDay() + 6) % 7) * DAY_MS;
  return {today, monday, now:now.getTime()};
}

export function memberships(c: Profile, facts: CustomerFacts | undefined, w: ReturnType<typeof windows>) {
  const high = c.visit_priority === 'high' || (c.total_premium ?? 0) >= 100000;
  const last = facts?.lastContactAt ? Date.parse(facts.lastContactAt) : NaN;
  const dormant = last <= w.now - 30 * DAY_MS;
  const matches: Record<FollowupView, boolean> = {
    all:true, priority:high, overdue:false, today:false, next_week:false,
    contacted:last >= w.monday, contacted_7d:last >= w.now - 7 * DAY_MS,
    no_contact_30d:dormant, never_contacted:!Number.isFinite(last),
    orphan:!!facts?.orphan, vip_dormant:high && dormant,
  };
  for (const task of facts?.open ?? []) {
    if (!task.due_at) continue;
    const time = dueTime(task.due_at);
    if (time < w.today) matches.overdue = true;
    if (time >= w.today && time < w.today + DAY_MS) matches.today = true;
    if (time >= w.monday + 7 * DAY_MS && time < w.monday + 14 * DAY_MS &&
        ['call','invite','visit','policy_review'].includes(task.action_type)) matches.next_week = true;
  }
  return matches;
}

/** Keep both the list and each insights digest in the default desk order. */
export function byProfile(a: Profile,b: Profile) {
  if (a.total_premium == null && b.total_premium != null) return 1;
  if (b.total_premium == null && a.total_premium != null) return -1;
  return (b.total_premium ?? 0) - (a.total_premium ?? 0) ||
    a.name.localeCompare(b.name,'zh-CN') || a.id.localeCompare(b.id);
}
/** A preview commits to every position, including customers on later pages.
 *  Phone marks are keyed digests and stay server-side. */
export function selectionKey(rows: Array<{id:string; version:number; phoneMark:string}>) {
  const hash = createHash('sha256').update('screening-v2');
  for (const {id,version,phoneMark} of rows) hash.update(JSON.stringify([id,version,phoneMark]));
  return hash.digest('hex');
}
