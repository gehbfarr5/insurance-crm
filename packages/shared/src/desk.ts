import { phoneKind } from './dedup.js';
import { isValidIsoDate } from './v14-sync-rules.js';
import type { Customer, Interaction } from './schemas.js';

export const CALL_FILTERS = ['all', 'never_called', 'exclude_7d', 'exclude_rejected', 'invited'] as const;
export type CallFilter = (typeof CALL_FILTERS)[number];

export const FOLLOWUP_VIEWS = ['all', 'today', 'overdue', 'priority', 'next_week', 'contacted', 'contacted_7d', 'no_contact_30d', 'never_contacted', 'orphan', 'vip_dormant'] as const;
export type FollowupView = (typeof FOLLOWUP_VIEWS)[number];

export const FOLLOWUP_VIEW_LABELS: Record<FollowupView, string> = {
  all:'全部客户', today:'今天跟进', overdue:'逾期跟进', priority:'重点跟进',
  next_week:'下周联系', contacted:'本周已联系', contacted_7d:'近 7 天已联系',
  no_contact_30d:'满 30 天未回访', never_contacted:'从未有效联系',
  orphan:'孤儿单客户', vip_dormant:'重点客户满 30 天未回访',
};

export const DESK_SORT_FIELDS = ['premium', 'age', 'call_count', 'last_call_at'] as const;
export type DeskSortField = (typeof DESK_SORT_FIELDS)[number];

/** Aggregated phone-call stats used to avoid dialing the same customer repeatedly. */
export interface CallStats {
  call_count: number;
  last_call_at: string | null;
  last_call_outcome: Interaction['outcome'] | null;
  last_call_summary: string | null;
  ever_rejected: boolean;
  ever_invited: boolean;
}

export const EMPTY_CALL_STATS: CallStats = {
  call_count: 0,
  last_call_at: null,
  last_call_outcome: null,
  last_call_summary: null,
  ever_rejected: false,
  ever_invited: false,
};

/** Customer row for the outbound-call desk (plaintext phone/ID, age and call stats included). */
export type DeskCustomer = Customer & CallStats & {
  age: number | null; id_no: string | null; last_contact_at?: string | null; original_position?: number;
  phone_review?: 'changed' | 'unknown';
};

export interface DeskResponse {
  selection_key?: string;
  as_of?: string;
  original_total?: number;
  unavailable_count?: number;
  unavailable_positions?: number[];
  original_page?: boolean;
  items: DeskCustomer[];
  total: number;
  limit: number;
  offset: number;
  view_counts?: Record<FollowupView, number>;
}

/** Epoch-based civil date helpers keep browser, Node and PostgreSQL on the same China business day. */
export function businessDay(now: Date): string {
  return new Date(now.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
}

export function phoneRestriction(c: Pick<Customer, 'tags' | 'primary_phone'> & {status: string}): string | null {
  if (c.status !== 'active') return '客户已停用';
  if (c.tags?.some(tag => ['停止联系','暂停联系','禁止联系'].includes(tag.trim()))) return '客户已要求暂停联系';
  if (c.tags?.some(tag => tag.trim() === '仅微信')) return '客户仅微信联系，已暂停电话';
  if (c.tags?.some(tag => ['暂停电话','不再电话','请勿来电','拒绝电话'].includes(tag.trim()))) {
    return '客户已要求暂停电话联系';
  }
  const kind = phoneKind(c.primary_phone);
  if (kind === 'missing') return '待补充号码';
  if (kind === 'invalid') return '号码格式有误，请先核对';
  return null;
}

export function ageFromBirthday(
  birthday: string | null | undefined,
  ageOverride?: number | null,
  now: Date = new Date(),
): number | null {
  const estimate = ageOverride ?? null;
  if (!birthday) return estimate;
  const m = birthday.trim().match(/^(\d{4})[-/.]?(\d{1,2})[-/.]?(\d{1,2})/);
  if (!m) return estimate;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const [currentYear, nowMonth, nowDay] = businessDay(now).split('-').map(Number);
  if (year < 1900 || year > currentYear || month < 1 || month > 12 || day < 1 ||
      day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return estimate;
  let age = currentYear - year;
  if (nowMonth < month || (nowMonth === month && nowDay < day)) age -= 1;
  return age >= 0 && age <= 120 ? age : estimate;
}

export function birthdayIssue(birthday?: string | null, now = new Date()): string | null {
  if (!birthday) return null;
  if (!isValidIsoDate(birthday) || birthday < '1900-01-01') return '请核对出生日期，需为 1900 年起的真实日期';
  if (birthday > businessDay(now)) return '出生日期不能晚于今天（北京时间）';
  return null;
}

export function ageLabel(customer: Pick<Customer, 'birthday' | 'age_override'>, now = new Date()): string {
  const years = ageFromBirthday(customer.birthday, null, now);
  if (years != null) return years + ' 周岁（按生日）';
  return customer.age_override != null ? customer.age_override + ' 岁（手填估龄）' : '年龄待补';
}

export function isFutureCall(at: string, now = new Date()) {
  return Date.parse(at) > now.getTime() + 2 * 60_000;
}

export const WECHAT_PREFIX = '微信跟进';
type ContactPlan = { action_type?: string; title?: string };
export function isCallTask(task: ContactPlan) {
  if (task.action_type === 'call') return true;
  if (task.action_type && task.action_type !== 'other') return false;
  // Unclassified tasks may contain a call instruction. Checking a phone number
  // or transcribing a historical call is not by itself an outbound instruction.
  return /^(?:(?:今天|明天|下周|稍后|再次|主动|安排)\s*)?(?:回电|电话(?:联系|回访|跟进|邀约|沟通)|致电|打电话|拨打|拨号|外呼)/.test(task.title?.trim() ?? '');
}

export function wechatTitle(title?: string) {
  const original = title?.trim().replace(/^(?:回电|电话跟进|电话回访|致电|电话联系)[\s·，、：:-]*/, '');
  return !original || original === '回电' || original === '电话跟进' ? WECHAT_PREFIX
    : hasWechatPrefix(original) ? original : WECHAT_PREFIX + ' · ' + original;
}

function hasWechatPrefix(title: string) {
  return title === WECHAT_PREFIX || title.startsWith(WECHAT_PREFIX + ' · ');
}

export function isWechatTask(task: ContactPlan) {
  return task.action_type === 'other' && hasWechatPrefix(task.title ?? '');
}

export function allowsWechat(reason?: string | null) {
  return reason !== '客户已要求暂停联系' && reason !== '客户已停用';
}

export function conflictsWithPreference(task: ContactPlan, reason?: string | null) {
  return !!reason && (isCallTask(task) || (!allowsWechat(reason) && (task.title?.trim().startsWith(WECHAT_PREFIX) ?? false)));
}

export function aggregateCallStats(
  rows: Array<{ id?: string; customer_id: string; occurred_at: string; outcome: Interaction['outcome']; summary: string }>,
): Map<string, CallStats> {
  const sorted = [...rows].sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at) ||
    (b.id ?? '').localeCompare(a.id ?? ''));
  const out = new Map<string, CallStats>();
  for (const row of sorted) {
    const cur = out.get(row.customer_id);
    if (!cur) {
      out.set(row.customer_id, {
        call_count: 1,
        last_call_at: row.occurred_at,
        last_call_outcome: row.outcome,
        last_call_summary: row.summary,
        ever_rejected: row.outcome === 'rejected',
        ever_invited: row.outcome === 'invited',
      });
      continue;
    }
    cur.call_count += 1;
    if (row.outcome === 'rejected') cur.ever_rejected = true;
    if (row.outcome === 'invited') cur.ever_invited = true;
  }
  return out;
}
