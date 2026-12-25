import { phoneKind } from './dedup.js';
import { isValidIsoDate } from './v14-sync-rules.js';
import type { Customer, Interaction } from './schemas.js';

export const CALL_FILTERS = ['all', 'never_called', 'exclude_7d', 'exclude_rejected', 'invited', 'no_answer_2plus', 'wechat_only'] as const;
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
  consecutive_no_answer: number;
}

export const EMPTY_CALL_STATS: CallStats = {
  call_count: 0,
  last_call_at: null,
  last_call_outcome: null,
  last_call_summary: null,
  ever_rejected: false,
  ever_invited: false,
  consecutive_no_answer: 0,
};

/** Customer row for the outbound-call desk (plaintext phone/ID, age and call stats included). */
export type DeskCustomer = Customer & CallStats & {
  age: number | null; id_no: string | null; last_contact_at?: string | null; original_position?: number;
  phone_review?: 'changed' | 'unknown';
  last_wechat_at?: string | null;
  wechat_count?: number;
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
  const streakBroken = new Set<string>();
  for (const row of sorted) {
    const cur = out.get(row.customer_id);
    if (!cur) {
      const missed = row.outcome === 'no_answer';
      if (!missed) streakBroken.add(row.customer_id);
      out.set(row.customer_id, {
        call_count: 1,
        last_call_at: row.occurred_at,
        last_call_outcome: row.outcome,
        last_call_summary: row.summary,
        ever_rejected: row.outcome === 'rejected',
        ever_invited: row.outcome === 'invited',
        consecutive_no_answer: missed ? 1 : 0,
      });
      continue;
    }
    cur.call_count += 1;
    if (row.outcome === 'rejected') cur.ever_rejected = true;
    if (row.outcome === 'invited') cur.ever_invited = true;
    if (!streakBroken.has(row.customer_id)) {
      if (row.outcome === 'no_answer') cur.consecutive_no_answer += 1;
      else streakBroken.add(row.customer_id);
    }
  }
  return out;
}

export const WECHAT_TOUCH_SCENARIOS = [
  'missed_call',
  'campaign_invite',
  'service_check',
  'post_call_recap',
] as const;
export type WechatTouchScenario = (typeof WECHAT_TOUCH_SCENARIOS)[number];

export const WECHAT_TOUCH_LABELS: Record<WechatTouchScenario, string> = {
  missed_call: '未接补说明',
  campaign_invite: '活动轻邀约',
  service_check: '保单服务',
  post_call_recap: '沟通后补发',
};

const COMPOUND_SURNAMES = new Set([
  '欧阳', '司马', '上官', '诸葛', '端木', '皇甫', '慕容', '公孙', '夏侯',
  '东方', '南宫', '令狐', '宇文', '长孙', '轩辕', '司徒', '司空', '尉迟',
]);

export function customerSalutation(name: string, gender?: Customer['gender']): string {
  const cleaned = name.trim().replace(/\s+/g, '');
  if (!cleaned) return '您好';
  const isChinese = /^[\p{Script=Han}]+$/u.test(cleaned);
  let surname = '';
  if (isChinese) {
    surname = cleaned.length >= 3 && COMPOUND_SURNAMES.has(cleaned.slice(0, 2))
      ? cleaned.slice(0, 2)
      : cleaned.slice(0, 1);
  }
  if (!surname) return `${cleaned}您好`;
  if (gender === '女') return `${surname}女士，您好`;
  if (gender === '男') return `${surname}先生，您好`;
  return `${surname}老师，您好`;
}

function formatCampaignTimeBeijing(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts + 8 * 3_600_000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  const hasTime = hh !== '00' || mi !== '00';
  return hasTime ? `${mm}月${dd}日 ${hh}:${mi}` : `${mm}月${dd}日`;
}

export interface WechatTouchDraftInput {
  name: string;
  gender?: Customer['gender'];
  scenario: WechatTouchScenario;
  consecutiveNoAnswer?: number;
  isOrphan?: boolean;
  campaign?: { name: string; event_date?: string | null; location?: string | null } | null;
  followupTitle?: string | null;
  followupDue?: string | null;
}

export function buildWechatTouchDraft(input: WechatTouchDraftInput): string {
  const greet = customerSalutation(input.name, input.gender);
  switch (input.scenario) {
    case 'missed_call':
      return `${greet}，刚刚给您打过电话没接通，怕您不方便接听或以为是陌生号码，先在微信给您留个言。方便时您随时回我一条消息或约个合适的时间即可，打扰您了。`;
    case 'campaign_invite': {
      const c = input.campaign;
      if (!c?.name?.trim()) {
        return `${greet}，近期公司有一场线下客户活动，想着先在微信上跟您简单说一声，看您时间是否方便。如果您有兴趣了解时间地点，回复我一句，我发详细安排给您。`;
      }
      const when = formatCampaignTimeBeijing(c.event_date);
      const where = c.location?.trim();
      const parts = [`「${c.name.trim()}」`];
      if (when) parts.push(`时间在 ${when}`);
      if (where) parts.push(`地点在 ${where}`);
      return `${greet}，近期有一场${parts.join('，')}。先在微信上轻声问问您，那天方不方便来看看？没关系，方便的话回我一句我再给您留位置。`;
    }
    case 'service_check':
      return input.isOrphan
        ? `${greet}，这边是您太平洋人寿原有保单的对接服务顾问。平时如果您对保单权益、缴费时间或理赔服务有任何需要查询的地方，随时微信留言给我就好，祝您顺心。`
        : `${greet}，最近一直没打扰您，在微信上简单问候一下。您的保单服务或家庭保障如果有任何想了解或需要协助的地方，随时给我发消息就好。`;
    case 'post_call_recap': {
      const item = input.followupTitle?.trim();
      const due = input.followupDue?.trim();
      const detail = item && due
        ? `后续约定事项：${item}（${due}）。`
        : item
          ? `后续约定事项：${item}。`
          : due
            ? `下次联系时间暂定：${due}。`
            : '刚聊到的要点我先帮您整理备查。';
      return `${greet}，谢谢刚刚接听电话。${detail}您核对一下，有需要调整的时间或想补充的问题随时微信告诉我。`;
    }
  }
}

export function defaultWechatScenario(input: {
  consecutiveNoAnswer?: number;
  lastCallOutcome?: string | null;
  hasActiveCampaign?: boolean;
  isWechatOnly?: boolean;
}): WechatTouchScenario {
  if ((input.consecutiveNoAnswer ?? 0) >= 1 || input.lastCallOutcome === 'no_answer') {
    return 'missed_call';
  }
  if (input.hasActiveCampaign) return 'campaign_invite';
  return 'service_check';
}
