import { z } from 'zod';
import { FOLLOWUP_VIEWS, CALL_FILTERS, type DeskCustomer } from './desk.js';
import { agentProvider, type CalendarEntry, type TodaySource } from './intake.js';
import { isValidIsoDate } from './v14-sync-rules.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDate, '请使用真实日期');
const years = z.number().int().min(0).max(120);
const premium = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const calendarIntent = z.object({
  kind: z.literal('calendar'),
  from: date,
  through: date,
}).strict();
const screeningFilters = z.object({
  view: z.enum(FOLLOWUP_VIEWS).exclude(['all']).optional(),
  address_query: z.string().trim().min(1).max(80).optional(),
  gender: z.enum(['男', '女']).optional(),
  min_age: years.optional(),
  max_age: years.optional(),
  min_premium: premium.optional(),
  max_premium: premium.optional(),
  call_filter: z.enum(CALL_FILTERS).exclude(['all']).optional(),
}).strict();
const screeningIntent = z.object({ kind: z.literal('screening'), filters: screeningFilters }).strict();
const clarifyIntent = z.object({ kind: z.literal('clarify'), question: z.string().trim().min(1).max(180) }).strict();

export const todayQueryIntent = z.discriminatedUnion('kind', [
  calendarIntent, screeningIntent, clarifyIntent,
]).superRefine((intent, context) => {
  if (intent.kind === 'calendar') {
    const days = (Date.parse(intent.through) - Date.parse(intent.from)) / 86_400_000;
    if (days < 0 || days >= 63) {
      context.addIssue({ code: 'custom', path: ['through'], message: '日期范围须在 1 至 63 天内' });
    }
  } else if (intent.kind === 'screening') {
    const filters = intent.filters;
    if (!Object.values(filters).some(value => value !== undefined)) {
      context.addIssue({ code: 'custom', path: ['filters'], message: '至少需要一个明确的筛客条件' });
    }
    if ((filters.min_age ?? 0) > (filters.max_age ?? 120)) {
      context.addIssue({ code: 'custom', path: ['filters', 'max_age'], message: '年龄上限小于下限' });
    }
    if ((filters.min_premium ?? 0) > (filters.max_premium ?? Number.MAX_SAFE_INTEGER)) {
      context.addIssue({ code: 'custom', path: ['filters', 'max_premium'], message: '保费上限小于下限' });
    }
  }
});

export const todayQueryRequest = z.object({
  text: z.string().trim().min(1).max(600),
  provider: agentProvider.or(z.literal('manual')).optional(),
}).strict();

export type TodayQueryRequest = z.infer<typeof todayQueryRequest>;
export type TodayQueryIntent = z.infer<typeof todayQueryIntent>;
export type TodayScreeningFilters = z.infer<typeof screeningFilters>;
export type TodayQueryCustomer = Pick<DeskCustomer, 'id' | 'name' | 'gender' | 'age' | 'last_call_at'>;
export type TodayQueryResult =
  | (z.infer<typeof calendarIntent> & { calendar: TodaySource<CalendarEntry> })
  | (z.infer<typeof screeningIntent> & {
      items: TodayQueryCustomer[];
      total: number;
      selection_key?: string;
      read_at: string;
    })
  | z.infer<typeof clarifyIntent>;

export interface TodayCareMoment {
  kind: 'birthday' | 'policy_anniversary';
  customer_id: string;
  customer_name: string;
  date: string;
  days_until: number;
  detail: string;
  annual_premium?: number | null;
}

export interface TodayFunnelBucket {
  key: 'high_priority' | 'never_called' | 'contacted_7d' | 'dormant_30d' | 'orphan_policy' | 'never_contacted';
  selection_key?: string;
  filters: TodayScreeningFilters;
  label: string;
  count: number;
}

export interface TodayInsights {
  generated_at: string;
  upcoming_anniversaries_30d: number;
  upcoming_birthdays_30d: number;
  vip_selection_key: string;
  /** @deprecated No independently verified payment schedule is available. */
  upcoming_renewals_30d: {
    count: number;
    total_annual_premium: number;
  };
  vip_uncontacted_30d: number;
  care_moments: TodayCareMoment[];
  funnel: TodayFunnelBucket[];
}
