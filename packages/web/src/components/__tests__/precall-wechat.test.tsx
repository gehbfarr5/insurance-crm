import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { DeskCustomer } from '@insurance-crm/shared';
import type { Customer360Response } from '../../api.js';
import { PreCallBrief } from '../PreCallBrief.js';
import { WechatTouchDialog } from '../WechatTouchDialog.js';

function makeCustomer(overrides: Partial<DeskCustomer> = {}): DeskCustomer {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    legacy_group_key: null,
    name: '示例客户甲',
    gender: '女',
    birthday: '1970-05-01',
    birthday_source: 'manual',
    age_override: null,
    age: 56,
    primary_phone: '13900001111',
    phones: [{ value: '13900001111', label: 'mobile', is_primary: true }],
    address: '示例区',
    company_or_occupation: null,
    family_members_count: null,
    id_no: null,
    id_no_masked: null,
    id_no_checksum_ok: null,
    kjgx_customer_no: null,
    kjgx_db_customer_id: null,
    kjgx_customer_level: null,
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
    policy_total: 2,
    total_premium: 36000,
    premium_bucket: null,
    premium_status: null,
    premium_source: null,
    insurer_asset_wan: null,
    allocatable_quota_wan: null,
    source_type: 'manual',
    rapport_tag: 'neutral',
    visit_priority: 'high',
    next_followup_at: null,
    manual_summary: null,
    tags: [],
    data_quality_flags: [],
    field_provenance: {},
    status: 'active',
    merged_into_id: null,
    version: 1,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-20T00:00:00.000Z',
    deleted_at: null,
    call_count: 3,
    last_call_at: '2026-12-24T02:00:00.000Z',
    last_call_outcome: 'no_answer',
    last_call_summary: '未接，待改天再联系',
    ever_rejected: false,
    ever_invited: false,
    consecutive_no_answer: 2,
    wechat_count: 1,
    last_wechat_at: '2026-12-25T01:00:00.000Z',
    ...overrides,
  };
}

function makeDetail(customer: DeskCustomer): Customer360Response {
  return {
    customer,
    policies: [
      {
        id: 'p1',
        customer_id: customer.id,
        policy_no: 'POL-TEST-1',
        insurer: '中国太平洋人寿',
        product_name: '示例终身寿险',
        holder_role: '投保人',
        effective_date: '2020-01-01',
        annual_premium: 36000,
        payment_term: '20年',
        policy_status: '有效',
        is_orphan_policy: true,
        coverage_gap_note: null,
        source: 'manual',
        version: 1,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    interactions: [],
    followups: [
      {
        id: 'f1',
        customer_id: customer.id,
        interaction_id: null,
        title: '确认周六是否方便见面',
        action_type: 'other',
        due_at: '2026-12-26',
        priority: 'medium',
        status: 'open',
        completed_at: null,
        notes: null,
        icloud_reminder_id: null,
        icloud_list_id: null,
        icloud_etag: null,
        last_synced_payload: null,
        sync_state: 'unlinked',
        version: 1,
        created_by_actor: 'human_web',
        created_at: '2026-12-20T00:00:00.000Z',
        updated_at: '2026-12-20T00:00:00.000Z',
      },
    ],
    external_links: [],
    pending_jobs: [],
    open_conflicts: [],
  };
}

describe('L-03 PreCallBrief and WechatTouchDialog', () => {
  it('renders objective 3-second brief with streak warning and no fabricated scores', () => {
    const customer = makeCustomer();
    const detail = makeDetail(customer);
    const html = renderToStaticMarkup(
      <PreCallBrief customer={customer} detail={detail} onWechatTouch={vi.fn()} />,
    );
    expect(html).toContain('拨前速览');
    expect(html).toContain('孤儿单');
    expect(html).toContain('重点');
    expect(html).toContain('连未接 2 次');
    expect(html).toContain('示例终身寿险');
    expect(html).toContain('微信 1 次');
    expect(html).toContain('确认周六是否方便见面');
    expect(html).toContain('微信轻触达');
    expect(html).not.toContain('热度分');
    expect(html).not.toContain('意愿分');
  });

  it('renders compact background strip for CallRecorder', () => {
    const customer = makeCustomer();
    const detail = makeDetail(customer);
    const html = renderToStaticMarkup(
      <PreCallBrief mode="compact" customer={customer} detail={detail} />,
    );
    expect(html).toContain('crm-precall-brief--compact');
    expect(html).toContain('示例终身寿险');
    expect(html).toContain('未结待办');
    expect(html).not.toContain('微信轻触达');
  });

  it('hides WeChat touch button when customer paused all contact', () => {
    const customer = makeCustomer({ tags: ['停止联系'] });
    const html = renderToStaticMarkup(
      <PreCallBrief customer={customer} onWechatTouch={vi.fn()} />,
    );
    expect(html).not.toContain('微信轻触达');
  });

  it('renders two-step copy-then-log WechatTouchDialog with zero auto-send claim', () => {
    const customer = makeCustomer();
    const html = renderToStaticMarkup(
      <WechatTouchDialog customer={customer} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    expect(html).toContain('微信轻触达');
    expect(html).toContain('未接补说明');
    expect(html).toContain('活动轻邀约');
    expect(html).toContain('保单服务');
    expect(html).toContain('沟通后补发');
    expect(html).toContain('1. 复制话术');
    expect(html).toContain('2. 已发微信，留痕');
    expect(html).toContain('不会自动发送微信或写日历');
  });
});
