import { z } from 'zod';
import type { Customer } from './schemas.js';
import { formatV14GroupEventTitle, stripGroupEventTitlePrefix } from './v14-sync-rules.js';

export const WECHAT_OPPORTUNITY_CATEGORIES = [
  'company_event',
  'client_benefit',
  'product_notice',
  'training',
  'other',
] as const;
export const WechatOpportunityCategorySchema = z.enum(WECHAT_OPPORTUNITY_CATEGORIES);
export type WechatOpportunityCategory = z.infer<typeof WechatOpportunityCategorySchema>;

export const WECHAT_OPPORTUNITY_RELEVANCE = ['high', 'medium', 'low_noise'] as const;
export const WechatOpportunityRelevanceSchema = z.enum(WECHAT_OPPORTUNITY_RELEVANCE);
export type WechatOpportunityRelevance = z.infer<typeof WechatOpportunityRelevanceSchema>;

export const WECHAT_REGISTRATION_TYPES = [
  'advisor_self',
  'client_proxy',
  'client_and_advisor',
  'info_only',
] as const;
export const WechatRegistrationTypeSchema = z.enum(WECHAT_REGISTRATION_TYPES);
export type WechatRegistrationType = z.infer<typeof WechatRegistrationTypeSchema>;

export const WECHAT_OPPORTUNITY_STATUSES = ['pending_review', 'promoted', 'dismissed'] as const;
export const WechatOpportunityStatusSchema = z.enum(WECHAT_OPPORTUNITY_STATUSES);
export type WechatOpportunityStatus = z.infer<typeof WechatOpportunityStatusSchema>;

export const WechatMatchCriteriaSchema = z.object({
  min_premium: z.number().nonnegative().nullable().optional(),
  min_asset_wan: z.number().nonnegative().nullable().optional(),
  kjgx_levels: z.array(z.string().trim().min(1).max(60)).max(20).optional().default([]),
  keywords: z.array(z.string().trim().min(1).max(60)).max(20).optional().default([]),
  rationale: z.string().trim().max(400).nullable().optional(),
});
export type WechatMatchCriteria = z.infer<typeof WechatMatchCriteriaSchema>;

export const WechatMatchedCustomerSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  primary_phone: z.string().nullable(),
  kjgx_customer_level: z.string().nullable(),
  total_premium: z.number().nullable(),
  match_reasons: z.array(z.string()),
});
export type WechatMatchedCustomer = z.infer<typeof WechatMatchedCustomerSchema>;

export const WechatWatchedGroupSchema = z.object({
  chat_username: z.string().min(1),
  chat_name: z.string().min(1),
  enabled: z.boolean(),
  last_scanned_timestamp: z.number().int().nonnegative(),
  last_scanned_at: z.string().nullable(),
  updated_at: z.string().optional(),
});
export type WechatWatchedGroup = z.infer<typeof WechatWatchedGroupSchema>;

export const WechatGroupSessionSchema = z.object({
  chat_username: z.string().min(1),
  chat_name: z.string().min(1),
  unread: z.number().int().nonnegative().nullable().default(null),
  last_time: z.string().nullable().default(null),
  last_timestamp: z.number().int().nonnegative().nullable().default(null),
  last_msg_type: z.string().nullable().default(null),
  enabled: z.boolean(),
  last_scanned_timestamp: z.number().int().nonnegative(),
  last_scanned_at: z.string().nullable(),
});
export type WechatGroupSession = z.infer<typeof WechatGroupSessionSchema>;

export const WechatExtractedOpportunitySchema = z.object({
  category: WechatOpportunityCategorySchema.default('other'),
  relevance: WechatOpportunityRelevanceSchema.default('medium'),
  title: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(1500),
  event_date: z.string().datetime({ offset: true }).nullable().optional(),
  event_end_date: z.string().datetime({ offset: true }).nullable().optional(),
  registration_deadline: z.string().datetime({ offset: true }).nullable().optional(),
  location: z.string().trim().max(240).nullable().optional(),
  audience_criteria: z.string().trim().max(400).nullable().optional(),
  registration_type: WechatRegistrationTypeSchema.default('info_only'),
  action_steps: z.array(z.string().trim().min(1).max(240)).max(12).optional().default([]),
  has_key_image: z.boolean().optional().default(false),
  source_local_ids: z.array(z.number().int().nonnegative()).max(40).optional().default([]),
  source_excerpt: z.string().trim().max(1200).optional().default(''),
  match_criteria: WechatMatchCriteriaSchema.optional().default({ kjgx_levels: [], keywords: [] }),
});
export type WechatExtractedOpportunity = z.infer<typeof WechatExtractedOpportunitySchema>;

export const WechatOpportunitySchema = z.object({
  id: z.string().uuid(),
  dedup_key: z.string(),
  chat_username: z.string(),
  chat_name: z.string(),
  source_msg_ids: z.array(z.number().int().nonnegative()),
  source_excerpt: z.string(),
  has_key_image: z.boolean(),
  category: WechatOpportunityCategorySchema,
  relevance: WechatOpportunityRelevanceSchema,
  title: z.string(),
  summary: z.string(),
  event_date: z.string().nullable(),
  event_end_date: z.string().nullable(),
  registration_deadline: z.string().nullable(),
  location: z.string().nullable(),
  audience_criteria: z.string().nullable(),
  registration_type: WechatRegistrationTypeSchema,
  action_steps: z.array(z.string()),
  match_criteria: WechatMatchCriteriaSchema,
  matched_customer_count: z.number().int().nonnegative(),
  matched_customer_ids: z.array(z.string()),
  matched_customers: z.array(WechatMatchedCustomerSchema).optional(),
  status: WechatOpportunityStatusSchema,
  promoted_campaign_id: z.string().uuid().nullable(),
  calendar_sync_status: z.string().nullable(),
  notes: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type WechatOpportunity = z.infer<typeof WechatOpportunitySchema>;

export const WechatPromoteInputSchema = z.object({
  request_id: z.string().uuid(),
  name: z.string().trim().min(1).max(200),
  event_date: z.string().datetime({ offset: true }).nullable().optional(),
  event_end_date: z.string().datetime({ offset: true }).nullable().optional(),
  location: z.string().trim().max(240).nullable().optional(),
  notes: z.string().trim().max(20_000).nullable().optional(),
  customer_ids: z.array(z.string().uuid()).max(200).optional().default([]),
  sync_google_calendar: z.boolean().optional().default(false),
});
export type WechatPromoteInput = z.infer<typeof WechatPromoteInputSchema>;

export const WECHAT_REGISTRATION_TYPE_LABELS: Record<WechatRegistrationType, string> = {
  advisor_self: '本人报名',
  client_proxy: '代客报名',
  client_and_advisor: '伙伴+客户双轨',
  info_only: '信息通知',
};

export const WECHAT_CATEGORY_LABELS: Record<WechatOpportunityCategory, string> = {
  company_event: '公司活动',
  client_benefit: '客户权益',
  product_notice: '产品通知',
  training: '内部培训',
  other: '其他',
};

export function normalizeOpportunityTitle(title: string): string {
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim()
    .slice(0, 80);
}

/**
 * Browser-safe normalized identity seed used by the server to compute SHA-256 dedup_key.
 */
export function buildOpportunityDedupSeed(
  chatUsername: string,
  title: string,
  eventDateIso?: string | null,
  deadlineIso?: string | null,
): string {
  const normTitle = normalizeOpportunityTitle(title);
  const anchorDay = (eventDateIso ?? deadlineIso ?? '').slice(0, 10);
  return `${chatUsername.trim()}|${normTitle}|${anchorDay}`;
}

/**
 * Objective fact-based customer matching (D-012: never invent warmth/relationship scores).
 */
export function matchOpportunityCustomers(
  customers: Customer[],
  criteria?: Partial<WechatMatchCriteria> | null,
  limit = 20,
): { totalCount: number; matches: WechatMatchedCustomer[] } {
  const active = customers.filter((c) => !c.deleted_at && c.status === 'active');
  if (!criteria) return { totalCount: 0, matches: [] };

  const minPremium =
    typeof criteria.min_premium === 'number' && Number.isFinite(criteria.min_premium) && criteria.min_premium > 0
      ? criteria.min_premium
      : null;
  const minAssetWan =
    typeof criteria.min_asset_wan === 'number' && Number.isFinite(criteria.min_asset_wan) && criteria.min_asset_wan > 0
      ? criteria.min_asset_wan
      : null;
  const levels = (criteria.kjgx_levels ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const keywords = (criteria.keywords ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean);

  if (minPremium === null && minAssetWan === null && levels.length === 0 && keywords.length === 0) {
    return { totalCount: 0, matches: [] };
  }

  const scored: Array<{ item: WechatMatchedCustomer; reasonCount: number; hasPhone: number; premium: number }> = [];

  for (const c of active) {
    const reasons: string[] = [];

    if (minPremium !== null && c.total_premium !== null && c.total_premium >= minPremium) {
      reasons.push(`保费 ≥ ${minPremium}`);
    }
    if (minAssetWan !== null && c.insurer_asset_wan !== null && c.insurer_asset_wan >= minAssetWan) {
      reasons.push(`资产 ≥ ${minAssetWan}万`);
    }
    if (levels.length > 0 && c.kjgx_customer_level) {
      const custLevel = c.kjgx_customer_level.toLowerCase();
      if (levels.some((lvl) => custLevel.includes(lvl) || lvl.includes(custLevel))) {
        reasons.push(`客户等级：${c.kjgx_customer_level}`);
      }
    }
    if (keywords.length > 0) {
      const haystack = [
        c.name,
        c.address ?? '',
        c.company_or_occupation ?? '',
        c.manual_summary ?? '',
        c.tags.join(' '),
        c.kjgx_customer_level ?? '',
      ]
        .join(' ')
        .toLowerCase();
      const hitKeywords = keywords.filter((kw) => haystack.includes(kw));
      if (hitKeywords.length > 0) {
        reasons.push(`资料命中：${hitKeywords.slice(0, 3).join('、')}`);
      }
    }

    if (reasons.length === 0) continue;

    scored.push({
      item: {
        id: c.id,
        name: c.name,
        primary_phone: c.primary_phone,
        kjgx_customer_level: c.kjgx_customer_level,
        total_premium: c.total_premium,
        match_reasons: reasons,
      },
      reasonCount: reasons.length,
      hasPhone: c.primary_phone ? 1 : 0,
      premium: c.total_premium ?? -1,
    });
  }

  scored.sort(
    (a, b) =>
      b.reasonCount - a.reasonCount ||
      b.hasPhone - a.hasPhone ||
      b.premium - a.premium ||
      a.item.name.localeCompare(b.item.name, 'zh-CN'),
  );

  return {
    totalCount: scored.length,
    matches: scored.slice(0, Math.max(1, limit)).map((x) => x.item),
  };
}

function formatBeijingDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ts));
}

export function formatOpportunityCampaignNotes(
  opp: Pick<
    WechatOpportunity,
    | 'title'
    | 'summary'
    | 'category'
    | 'event_date'
    | 'event_end_date'
    | 'registration_deadline'
    | 'location'
    | 'audience_criteria'
    | 'registration_type'
    | 'action_steps'
    | 'chat_name'
    | 'has_key_image'
  >,
): string {
  const lines: string[] = ['活动信息'];
  lines.push(`活动性质：${WECHAT_CATEGORY_LABELS[opp.category]} · ${opp.title}`);
  const startText = formatBeijingDateTime(opp.event_date);
  const endText = formatBeijingDateTime(opp.event_end_date);
  if (startText) {
    lines.push(`活动时间：${startText}${endText ? ` 至 ${endText}` : ''}（北京时间）`);
  }
  if (opp.location) lines.push(`活动地点：${opp.location}`);
  if (opp.audience_criteria) lines.push(`适用客群：${opp.audience_criteria}`);
  lines.push(`报名方式：${WECHAT_REGISTRATION_TYPE_LABELS[opp.registration_type]}`);
  const deadlineText = formatBeijingDateTime(opp.registration_deadline);
  if (deadlineText) lines.push(`报名截止：${deadlineText}（北京时间）`);
  lines.push(`来源微信群：${opp.chat_name}`);
  if (opp.has_key_image) {
    lines.push('⚠️ 含关键配图，请在微信核对原海报/二维码');
  }
  lines.push('');
  lines.push('活动摘要');
  lines.push(opp.summary);
  if (opp.action_steps.length > 0) {
    lines.push('');
    lines.push('行动要点');
    for (const step of opp.action_steps) {
      lines.push(`- ${step}`);
    }
  }
  return lines.join('\n');
}

/**
 * Formats an empty-session group activity Calendar title per insurance-ops-spec v1.6.1:
 * `👥 [活动名称]` with NO status emoji when no confirmed/invited clients yet.
 */
export function formatEmptyGroupEventTitle(name: string): string {
  const cleaned = stripGroupEventTitlePrefix(name).trim() || name.trim();
  const capped = cleaned.length > 36 ? cleaned.slice(0, 36).trim() : cleaned;
  return formatV14GroupEventTitle(capped, false, []);
}
