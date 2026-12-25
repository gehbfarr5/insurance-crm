import { describe, expect, it } from 'vitest';
import type { Customer } from '../schemas.js';
import {
  WechatExtractedOpportunitySchema,
  buildOpportunityDedupSeed,
  computeSixCriteriaChecklist,
  filterMessagesByAllowedSenders,
  formatEmptyGroupEventTitle,
  formatOpportunityCampaignNotes,
  matchOpportunityCustomers,
} from '../wechat-opportunities.js';

function makeCustomer(overrides: Partial<Customer>): Customer {
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    legacy_group_key: null,
    name: overrides.name ?? '测试客户甲',
    gender: '未知',
    birthday: null,
    birthday_source: 'unknown',
    age_override: null,
    primary_phone: overrides.primary_phone ?? null,
    phones: [],
    address: overrides.address ?? null,
    company_or_occupation: null,
    family_members_count: null,
    id_no_masked: null,
    id_no_checksum_ok: null,
    kjgx_customer_no: null,
    kjgx_db_customer_id: null,
    kjgx_customer_level: overrides.kjgx_customer_level ?? null,
    kjgx_temp_level: null,
    kjgx_temp_value: null,
    kjgx_customer_status: null,
    kjgx_work_status: null,
    kjgx_asset_index: null,
    kjgx_kyc_score: null,
    kjgx_service_num: null,
    kjgx_visit_num: null,
    kjgx_offline_visit_num: null,
    kjgx_metrics_synced_at: null,
    policy_total: 1,
    total_premium: overrides.total_premium ?? null,
    premium_bucket: null,
    premium_status: null,
    premium_source: null,
    insurer_asset_wan: overrides.insurer_asset_wan ?? null,
    allocatable_quota_wan: null,
    source_type: null,
    rapport_tag: 'unassessed',
    visit_priority: null,
    next_followup_at: null,
    manual_summary: overrides.manual_summary ?? null,
    tags: overrides.tags ?? [],
    data_quality_flags: [],
    field_provenance: {},
    status: overrides.status ?? 'active',
    merged_into_id: null,
    version: 1,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    deleted_at: overrides.deleted_at ?? null,
  };
}

describe('wechat-opportunities shared helpers (v2.5.1)', () => {
  it('validates extracted opportunity schema defaults including triage and update fields', () => {
    const parsed = WechatExtractedOpportunitySchema.parse({
      category: 'client_benefit',
      relevance: 'high',
      title: 'VIP体检预约截止提醒',
      summary: '星耀及以上会员需在月底前预约体检。',
      registration_type: 'client_and_advisor',
    });
    expect(parsed.triage_tier).toBe('A_advance');
    expect(parsed.update_kind).toBe('new_event');
    expect(parsed.action_steps).toEqual([]);
    expect(parsed.has_key_image).toBe(false);
    expect(parsed.match_criteria.keywords).toEqual([]);
  });

  it('builds cross-group deterministic dedup seed normalized on update_kind, title and day', () => {
    const a = buildOpportunityDedupSeed('【VIP】 健康体检！', '2026-12-31T09:00:00+08:00');
    const b = buildOpportunityDedupSeed('vip健康体检', '2026-12-31T18:00:00+08:00');
    const cancel = buildOpportunityDedupSeed('vip健康体检', '2026-12-31T18:00:00+08:00', null, 'cancellation');
    expect(a).toBe(b);
    expect(cancel).not.toBe(a);
  });

  it('computes 6 hard review criteria items accurately', () => {
    const items = computeSixCriteriaChecklist({
      category: 'company_event',
      audience_criteria: '示例星级客户',
      matched_customer_count: 3,
      event_date: '2027-01-10T14:00:00+08:00',
      checkin_time: '13:30 签到',
      registration_deadline: '2027-01-08T17:00:00+08:00',
      quota_note: '剩余 5 位',
      location: '市中心会议室',
      fee_or_ticket: '需购票 50 元',
      required_materials: '携带身份证',
      has_key_image: true,
      update_kind: 'reschedule',
      related_campaign_id: null,
    });
    expect(items).toHaveLength(6);
    expect(items.find((x) => x.key === 'audience')?.status).toBe('ok');
    expect(items.find((x) => x.key === 'time_checkin')?.detail).toContain('13:30');
    expect(items.find((x) => x.key === 'logistics')?.status).toBe('warn');
    expect(items.find((x) => x.key === 'change_check')?.status).toBe('warn');
  });

  it('matches active customers using only objective CRM facts', () => {
    const c1 = makeCustomer({
      id: '11111111-1111-4111-8111-111111111111',
      name: '示例甲',
      primary_phone: '13800000001',
      kjgx_customer_level: '星耀会员',
      total_premium: 50000,
      tags: ['体检关注'],
    });
    const c2 = makeCustomer({
      id: '22222222-2222-4222-8222-222222222222',
      name: '示例乙',
      primary_phone: '13800000002',
      total_premium: 30000,
    });
    const cDeleted = makeCustomer({
      id: '33333333-3333-4333-8333-333333333333',
      name: '已删示例',
      kjgx_customer_level: '星耀会员',
      total_premium: 80000,
      deleted_at: '2026-12-10T00:00:00.000Z',
    });

    const result = matchOpportunityCustomers([c1, c2, cDeleted], {
      min_premium: 20000,
      kjgx_levels: ['星耀'],
      keywords: ['体检'],
    });
    expect(result.totalCount).toBe(2);
    expect(result.matches[0]?.name).toBe('示例甲');
    expect(result.matches[0]?.match_reasons).toEqual(['保费 ≥ 20000', '客户等级：星耀会员', '资料命中：体检']);
    expect(result.matches[1]?.name).toBe('示例乙');
  });

  it('formats enriched campaign notes with merged source groups and logistics', () => {
    const text = formatOpportunityCampaignNotes({
      title: '演示沙龙',
      summary: '面向家庭保障规划客户。',
      category: 'company_event',
      event_date: '2027-01-10T14:00:00+08:00',
      event_end_date: '2027-01-10T16:00:00+08:00',
      checkin_time: '13:30',
      registration_deadline: '2027-01-08T17:00:00+08:00',
      location: '市中心会议室',
      fee_or_ticket: '免费',
      required_materials: '携带身份证',
      quota_note: '限 10 席',
      poster_or_form_url: 'https://example.com/form',
      audience_criteria: '星耀会员及以上',
      registration_type: 'client_proxy',
      action_steps: ['在群内接龙'],
      chat_name: '演示工作群甲',
      source_groups: [
        { chat_username: 'g1@chatroom', chat_name: '演示工作群甲' },
        { chat_username: 'g2@chatroom', chat_name: '演示工作群乙' },
      ],
      has_key_image: true,
    });
    expect(text).toContain('签到时间：13:30');
    expect(text).toContain('费用/购票：免费');
    expect(text).toContain('名额信息：限 10 席');
    expect(text).toContain('携带材料：携带身份证');
    expect(text).toContain('海报/表单链接：https://example.com/form');
    expect(text).toContain('演示工作群甲、演示工作群乙');
    expect(text).toContain('⚠️ 含关键配图');
  });

  it('formats empty-session group event title without status emoji', () => {
    expect(formatEmptyGroupEventTitle('✅📨 👥 演示客户沙龙')).toBe('👥 演示客户沙龙');
    expect(formatEmptyGroupEventTitle('新年权益宣讲会')).toBe('👥 新年权益宣讲会');
  });

  it('filters messages by per-group allowed senders whitelist cleanly', () => {
    const messages = [
      { id: 1, sender_username: 'admin_a', content: '通知1' },
      { id: 2, sender_username: 'colleague_b', content: '收到' },
      { id: 3, sender_username: null, content: '系统消息' },
      { id: 4, sender_username: ' admin_c ', content: '通知2' },
    ];
    expect(filterMessagesByAllowedSenders(messages, [])).toHaveLength(4);
    const filtered = filterMessagesByAllowedSenders(messages, [
      { username: 'admin_a' },
      { username: 'admin_c' },
    ]);
    expect(filtered.map((m) => m.id)).toEqual([1, 4]);
  });
});
