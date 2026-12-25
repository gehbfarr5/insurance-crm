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

export const WECHAT_TRIAGE_TIERS = [
  'A_advance',
  'B_poster_check',
  'C_internal_training',
  'D_ignore',
] as const;
export const WechatTriageTierSchema = z.enum(WECHAT_TRIAGE_TIERS);
export type WechatTriageTier = z.infer<typeof WechatTriageTierSchema>;

export const WECHAT_UPDATE_KINDS = [
  'new_event',
  'reschedule',
  'cancellation',
  'venue_change',
  'quota_update',
] as const;
export const WechatUpdateKindSchema = z.enum(WECHAT_UPDATE_KINDS);
export type WechatUpdateKind = z.infer<typeof WechatUpdateKindSchema>;

export const CAMPAIGN_REGISTRATION_STATUSES = [
  'not_registered',
  'placeholder',
  'submitted_pending_verify',
  'verified',
] as const;
export const CampaignRegistrationStatusSchema = z.enum(CAMPAIGN_REGISTRATION_STATUSES);
export type CampaignRegistrationStatus = z.infer<typeof CampaignRegistrationStatusSchema>;

export const WechatSourceGroupRefSchema = z.object({
  chat_username: z.string().min(1),
  chat_name: z.string().min(1),
});
export type WechatSourceGroupRef = z.infer<typeof WechatSourceGroupRefSchema>;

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

export const WechatAllowedSenderSchema = z.object({
  username: z.string().trim().min(1).max(160),
  display_name: z.string().trim().min(1).max(120),
});
export type WechatAllowedSender = z.infer<typeof WechatAllowedSenderSchema>;

export const WechatGroupMemberSchema = z.object({
  username: z.string().min(1),
  display: z.string(),
  contact_display: z.string().default(''),
  group_nickname: z.string().default(''),
  is_owner: z.boolean().default(false),
});
export type WechatGroupMember = z.infer<typeof WechatGroupMemberSchema>;

export const WechatWatchedGroupSchema = z.object({
  chat_username: z.string().min(1),
  chat_name: z.string().min(1),
  enabled: z.boolean(),
  allowed_senders: z.array(WechatAllowedSenderSchema).default([]),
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
  allowed_senders: z.array(WechatAllowedSenderSchema).default([]),
  last_scanned_timestamp: z.number().int().nonnegative(),
  last_scanned_at: z.string().nullable(),
});
export type WechatGroupSession = z.infer<typeof WechatGroupSessionSchema>;

export const WechatExtractedOpportunitySchema = z.object({
  category: WechatOpportunityCategorySchema.default('other'),
  relevance: WechatOpportunityRelevanceSchema.default('medium'),
  triage_tier: WechatTriageTierSchema.optional().default('A_advance'),
  update_kind: WechatUpdateKindSchema.optional().default('new_event'),
  related_campaign_id: z.string().uuid().nullable().optional(),
  title: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(1500),
  checkin_time: z.string().trim().max(120).nullable().optional(),
  event_date: z.string().datetime({ offset: true }).nullable().optional(),
  event_end_date: z.string().datetime({ offset: true }).nullable().optional(),
  registration_deadline: z.string().datetime({ offset: true }).nullable().optional(),
  location: z.string().trim().max(240).nullable().optional(),
  fee_or_ticket: z.string().trim().max(160).nullable().optional(),
  required_materials: z.string().trim().max(240).nullable().optional(),
  quota_note: z.string().trim().max(160).nullable().optional(),
  poster_or_form_url: z.string().trim().max(600).nullable().optional(),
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
  source_groups: z.array(WechatSourceGroupRefSchema).default([]),
  source_msg_ids: z.array(z.number().int().nonnegative()),
  source_excerpt: z.string(),
  has_key_image: z.boolean(),
  category: WechatOpportunityCategorySchema,
  relevance: WechatOpportunityRelevanceSchema,
  triage_tier: WechatTriageTierSchema.default('A_advance'),
  update_kind: WechatUpdateKindSchema.default('new_event'),
  related_campaign_id: z.string().uuid().nullable().default(null),
  title: z.string(),
  summary: z.string(),
  checkin_time: z.string().nullable().default(null),
  event_date: z.string().nullable(),
  event_end_date: z.string().nullable(),
  registration_deadline: z.string().nullable(),
  location: z.string().nullable(),
  fee_or_ticket: z.string().nullable().default(null),
  required_materials: z.string().nullable().default(null),
  quota_note: z.string().nullable().default(null),
  poster_or_form_url: z.string().nullable().default(null),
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

export const CampaignWechatLinkageSchema = z.object({
  campaign_id: z.string().uuid(),
  opportunity_id: z.string().uuid().nullable(),
  source_groups: z.array(WechatSourceGroupRefSchema).default([]),
  source_msg_ids: z.array(z.number().int().nonnegative()).default([]),
  poster_or_form_url: z.string().nullable(),
  registration_status: CampaignRegistrationStatusSchema,
  registration_note: z.string().nullable(),
  calendar_event_id: z.string().nullable(),
  updated_at: z.string(),
});
export type CampaignWechatLinkage = z.infer<typeof CampaignWechatLinkageSchema>;

export const UpdateCampaignLinkageInputSchema = z.object({
  poster_or_form_url: z.string().trim().max(600).nullable().optional(),
  registration_status: CampaignRegistrationStatusSchema.optional(),
  registration_note: z.string().trim().max(1000).nullable().optional(),
  calendar_event_id: z.string().trim().max(240).nullable().optional(),
}).strict();
export type UpdateCampaignLinkageInput = z.infer<typeof UpdateCampaignLinkageInputSchema>;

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

export const WECHAT_TRIAGE_LABELS: Record<WechatTriageTier, string> = {
  A_advance: 'A 级 · 立即推进',
  B_poster_check: 'B 级 · 待核海报',
  C_internal_training: 'C 级 · 内部培训',
  D_ignore: 'D 级 · 建议忽略',
};

export const WECHAT_UPDATE_KIND_LABELS: Record<WechatUpdateKind, string> = {
  new_event: '新活动',
  reschedule: '改期提醒',
  cancellation: '取消通知',
  venue_change: '地点变更',
  quota_update: '名额更新',
};

export const CAMPAIGN_REGISTRATION_STATUS_LABELS: Record<CampaignRegistrationStatus, string> = {
  not_registered: '未报名',
  placeholder: '占位中（绝不写日历）',
  submitted_pending_verify: '已报待核实',
  verified: '已核实报名',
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
 * Browser-safe CROSS-GROUP normalized identity seed used by the server to compute SHA-256 dedup_key.
 * Intentionally omits chatUsername so identical notices across multiple groups deduplicate into one card.
 */
export function buildOpportunityDedupSeed(
  title: string,
  eventDateIso?: string | null,
  deadlineIso?: string | null,
  updateKind: WechatUpdateKind = 'new_event',
): string {
  const normTitle = normalizeOpportunityTitle(title);
  const anchorDay = (eventDateIso ?? deadlineIso ?? '').slice(0, 10);
  return `${updateKind}|${normTitle}|${anchorDay}`;
}

export interface SixCriteriaItem {
  key: 'audience' | 'time_checkin' | 'deadline' | 'quota' | 'logistics' | 'change_check';
  label: string;
  status: 'ok' | 'warn' | 'missing';
  detail: string;
}

export function computeSixCriteriaChecklist(
  opp: Pick<
    WechatOpportunity,
    | 'category'
    | 'audience_criteria'
    | 'matched_customer_count'
    | 'event_date'
    | 'checkin_time'
    | 'registration_deadline'
    | 'quota_note'
    | 'location'
    | 'fee_or_ticket'
    | 'required_materials'
    | 'has_key_image'
    | 'update_kind'
    | 'related_campaign_id'
  >,
): SixCriteriaItem[] {
  const isTraining = opp.category === 'training';
  const audienceItem: SixCriteriaItem = isTraining
    ? { key: 'audience', label: '客群匹配', status: 'ok', detail: '内部培训，无需客群' }
    : opp.matched_customer_count > 0
      ? { key: 'audience', label: '客群匹配', status: 'ok', detail: `匹配 ${opp.matched_customer_count} 位` }
      : {
          key: 'audience',
          label: '客群匹配',
          status: opp.audience_criteria ? 'warn' : 'missing',
          detail: opp.audience_criteria ? '未命中现有客户' : '门槛待核实',
        };

  const timeItem: SixCriteriaItem = opp.event_date
    ? {
        key: 'time_checkin',
        label: '时间与签到',
        status: opp.has_key_image && !opp.checkin_time ? 'warn' : 'ok',
        detail: opp.checkin_time ? `含签到：${opp.checkin_time}` : '已有时间（请核对签到）',
      }
    : { key: 'time_checkin', label: '时间与签到', status: opp.has_key_image ? 'warn' : 'missing', detail: opp.has_key_image ? '待核原海报' : '未写明时间' };

  const deadlineItem: SixCriteriaItem = opp.registration_deadline
    ? { key: 'deadline', label: '报名截点', status: 'ok', detail: '已提取截止时间' }
    : { key: 'deadline', label: '报名截点', status: 'missing', detail: '待核截点' };

  const quotaItem: SixCriteriaItem = opp.quota_note
    ? { key: 'quota', label: '名额余量', status: 'ok', detail: opp.quota_note }
    : { key: 'quota', label: '名额余量', status: 'missing', detail: '未说明名额' };

  const feeLooksPaid = Boolean(opp.fee_or_ticket && !/免费|无费用|0元/.test(opp.fee_or_ticket));
  const logisticsParts = [
    opp.location ? `地点已备` : '缺地点',
    opp.fee_or_ticket ? `费用：${opp.fee_or_ticket}` : '费用待核',
    opp.required_materials ? `材料已注` : null,
  ].filter(Boolean);
  const logisticsItem: SixCriteriaItem = {
    key: 'logistics',
    label: '地点/费用/材料',
    status: feeLooksPaid || !opp.location ? 'warn' : 'ok',
    detail: logisticsParts.join(' · '),
  };

  const changeItem: SixCriteriaItem =
    opp.update_kind !== 'new_event'
      ? {
          key: 'change_check',
          label: '变更/取消核查',
          status: 'warn',
          detail: `${WECHAT_UPDATE_KIND_LABELS[opp.update_kind]}${opp.related_campaign_id ? '（已关联原场次）' : '（请核对原场次）'}`,
        }
      : {
          key: 'change_check',
          label: '变更/取消核查',
          status: 'ok',
          detail: '新活动，请留意后续改期',
        };

  return [audienceItem, timeItem, deadlineItem, quotaItem, logisticsItem, changeItem];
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
    | 'checkin_time'
    | 'registration_deadline'
    | 'location'
    | 'fee_or_ticket'
    | 'required_materials'
    | 'quota_note'
    | 'poster_or_form_url'
    | 'audience_criteria'
    | 'registration_type'
    | 'action_steps'
    | 'chat_name'
    | 'source_groups'
    | 'has_key_image'
  >,
): string {
  const lines: string[] = ['活动信息'];
  lines.push(`活动性质：${WECHAT_CATEGORY_LABELS[opp.category]} · ${opp.title}`);
  const startText = formatBeijingDateTime(opp.event_date);
  const endText = formatBeijingDateTime(opp.event_end_date);
  if (opp.checkin_time) lines.push(`签到时间：${opp.checkin_time}`);
  if (startText) {
    lines.push(`活动时间：${startText}${endText ? ` 至 ${endText}` : ''}（北京时间）`);
  }
  if (opp.location) lines.push(`活动地点：${opp.location}`);
  if (opp.fee_or_ticket) lines.push(`费用/购票：${opp.fee_or_ticket}`);
  if (opp.quota_note) lines.push(`名额信息：${opp.quota_note}`);
  if (opp.required_materials) lines.push(`携带材料：${opp.required_materials}`);
  if (opp.audience_criteria) lines.push(`适用客群：${opp.audience_criteria}`);
  lines.push(`报名方式：${WECHAT_REGISTRATION_TYPE_LABELS[opp.registration_type]}`);
  const deadlineText = formatBeijingDateTime(opp.registration_deadline);
  if (deadlineText) lines.push(`报名截止：${deadlineText}（北京时间）`);
  if (opp.poster_or_form_url) lines.push(`海报/表单链接：${opp.poster_or_form_url}`);
  const groupNames =
    opp.source_groups.length > 0
      ? [...new Set(opp.source_groups.map((g) => g.chat_name))].join('、')
      : opp.chat_name;
  lines.push(`来源微信群：${groupNames}`);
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

/**
 * Filters group messages to a per-group fixed sender whitelist before LLM extraction.
 * An empty whitelist keeps all messages (backwards compatible); a non-empty whitelist
 * excludes non-matching senders and messages with missing sender_username.
 */
export function filterMessagesByAllowedSenders<T extends { sender_username?: string | null }>(
  messages: T[],
  allowedSenders: ReadonlyArray<Pick<WechatAllowedSender, 'username'>>,
): T[] {
  if (allowedSenders.length === 0) return messages;
  const allowSet = new Set(
    allowedSenders.map((s) => s.username.trim()).filter((id) => id.length > 0),
  );
  if (allowSet.size === 0) return messages;
  return messages.filter((m) => {
    const senderId = typeof m.sender_username === 'string' ? m.sender_username.trim() : '';
    return senderId.length > 0 && allowSet.has(senderId);
  });
}
