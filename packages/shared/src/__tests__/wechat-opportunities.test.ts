import { describe, expect, it } from 'vitest';
import type { Customer } from '../schemas.js';
import {
  WechatExtractedOpportunitySchema,
  buildOpportunityDedupSeed,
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

describe('wechat-opportunities shared helpers', () => {
  it('validates extracted opportunity schema defaults', () => {
    const parsed = WechatExtractedOpportunitySchema.parse({
      category: 'client_benefit',
      relevance: 'high',
      title: 'VIP体检预约截止提醒',
      summary: '星耀及以上会员需在月底前预约体检。',
      registration_type: 'client_and_advisor',
    });
    expect(parsed.action_steps).toEqual([]);
    expect(parsed.has_key_image).toBe(false);
    expect(parsed.match_criteria.keywords).toEqual([]);
  });

  it('builds deterministic dedup seed normalized on title and day', () => {
    const a = buildOpportunityDedupSeed('demo@chatroom', '【VIP】 健康体检！', '2026-12-31T09:00:00+08:00');
    const b = buildOpportunityDedupSeed('demo@chatroom', 'vip健康体检', '2026-12-31T18:00:00+08:00');
    expect(a).toBe(b);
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

  it('formats structured campaign notes and flags key image', () => {
    const text = formatOpportunityCampaignNotes({
      title: '演示沙龙',
      summary: '面向家庭保障规划客户。',
      category: 'company_event',
      event_date: '2027-01-10T14:00:00+08:00',
      event_end_date: '2027-01-10T16:00:00+08:00',
      registration_deadline: '2027-01-08T17:00:00+08:00',
      location: '市中心会议室',
      audience_criteria: '星耀会员及以上',
      registration_type: 'client_proxy',
      action_steps: ['在群内接龙'],
      chat_name: '演示工作群',
      has_key_image: true,
    });
    expect(text).toContain('活动信息');
    expect(text).toContain('报名方式：代客报名');
    expect(text).toContain('⚠️ 含关键配图');
    expect(text).toContain('- 在群内接龙');
  });

  it('formats empty-session group event title without status emoji', () => {
    expect(formatEmptyGroupEventTitle('✅📨 👥 演示客户沙龙')).toBe('👥 演示客户沙龙');
    expect(formatEmptyGroupEventTitle('新年权益宣讲会')).toBe('👥 新年权益宣讲会');
  });
});
