import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CampaignListItem } from '@insurance-crm/shared';
import { WechatOpportunitiesPanel } from '../WechatOpportunitiesPanel.js';
import { CampaignsPage } from '../CampaignsPage.js';
import { CampaignLinkageCard } from '../CampaignLinkageCard.js';

describe('WechatOpportunitiesPanel & CampaignsPage integration (v2.5.1)', () => {
  it('renders triage/calendar rule notice, whitelist button, and status tabs in WechatOpportunitiesPanel', () => {
    const html = renderToStaticMarkup(
      <WechatOpportunitiesPanel active onToast={vi.fn()} onUnauthorized={vi.fn()} />,
    );
    expect(html).toContain('管理监听群');
    expect(html).toContain('立即扫描微信群');
    expect(html).toContain('不自动加日历');
    expect(html).toContain('占位报名永不写日历');
    expect(html).toContain('待审核');
    expect(html).toContain('已建场');
    expect(html).toContain('已忽略');
  });

  it('renders CampaignsPage tab switcher with 平台会档案 and 微信活动发现', () => {
    const html = renderToStaticMarkup(
      <CampaignsPage
        selectedId={null}
        onSelect={vi.fn()}
        onCustomer={vi.fn()}
        onToast={vi.fn()}
        onUnauthorized={vi.fn()}
      />,
    );
    expect(html).toContain('平台会档案');
    expect(html).toContain('微信活动发现');
  });

  it('renders CampaignLinkageCard client-first calendar prompt when first invited/confirmed client exists', () => {
    const baseCampaign: CampaignListItem = {
      id: '11111111-1111-4111-8111-111111111111',
      name: '示例沙龙',
      source_name: '微信群：示例群',
      event_date: '2027-01-10T06:00:00.000Z',
      status: 'active',
      notes: null,
      cancellation_reason: null,
      cancellation_source: null,
      event_binding: null,
      created_at: '2026-12-25T00:00:00.000Z',
      updated_at: '2026-12-25T00:00:00.000Z',
      members: [],
    };
    const emptyHtml = renderToStaticMarkup(<CampaignLinkageCard campaign={baseCampaign} onToast={vi.fn()} />);
    expect(emptyHtml).toContain('暂不写入日历');

    const withInvited: CampaignListItem = {
      ...baseCampaign,
      members: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          campaign_id: baseCampaign.id,
          customer_id: '33333333-3333-4333-8333-333333333333',
          customer_name: '示例甲',
          customer_phone_last4: '1234',
          stage: 'invited',
          invite_reply: 'invited',
          invite_result: null,
          notified_at: null,
          call_attempts: 1,
          last_call_at: null,
          round2_notes: null,
          created_at: '2026-12-25T00:00:00.000Z',
          updated_at: '2026-12-25T00:00:00.000Z',
        },
      ],
    };
    const invitedHtml = renderToStaticMarkup(<CampaignLinkageCard campaign={withInvited} onToast={vi.fn()} />);
    expect(invitedHtml).toContain('已有 1 位已邀约/已确认客户');
  });
});
