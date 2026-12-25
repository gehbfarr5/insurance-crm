import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CampaignListItem } from '@insurance-crm/shared';
import { WechatReviewList, WechatSettingsPanel } from '../WechatOpportunitiesPanel.js';
import { CampaignsPage } from '../CampaignsPage.js';
import { CampaignLinkageCard } from '../CampaignLinkageCard.js';
import { ReviewInbox } from '../ReviewInbox.js';

describe('WeChat activity discovery UX refactor (v2.5.2)', () => {
  it('renders streamlined WechatReviewList without admin clutter', () => {
    const html = renderToStaticMarkup(
      <WechatReviewList onToast={vi.fn()} onUnauthorized={vi.fn()} />,
    );
    expect(html).toContain('待审核');
    expect(html).toContain('已建场');
    expect(html).toContain('已忽略');
    expect(html).not.toContain('管理监听群');
    expect(html).not.toContain('立即扫描微信群');
    expect(html).not.toContain('扫描时间范围');
  });

  it('renders admin controls inside WechatSettingsPanel', () => {
    const html = renderToStaticMarkup(
      <WechatSettingsPanel active onToast={vi.fn()} onUnauthorized={vi.fn()} />,
    );
    expect(html).toContain('微信群活动发现');
    expect(html).toContain('监听群白名单');
    expect(html).toContain('立即扫描微信群');
  });

  it('renders 群活动 filter tab inside ReviewInbox', () => {
    const html = renderToStaticMarkup(
      <ReviewInbox
        callDrafts={[]}
        onResume={vi.fn()}
        onChanged={vi.fn()}
        onToast={vi.fn()}
        onSettings={vi.fn()}
        onCustomer={vi.fn()}
      />,
    );
    expect(html).toContain('群活动');
    expect(html).toContain('通话与预约');
  });

  it('keeps CampaignsPage focused on committed campaigns without full WeChat tab takeover', () => {
    const html = renderToStaticMarkup(
      <CampaignsPage
        selectedId={null}
        onSelect={vi.fn()}
        onCustomer={vi.fn()}
        onToast={vi.fn()}
        onUnauthorized={vi.fn()}
        onOpenWechatInbox={vi.fn()}
      />,
    );
    expect(html).toContain('平台会');
    expect(html).not.toContain('平台会视图切换');
    expect(html).not.toContain('微信活动发现');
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
    const invitedHtml = renderToStaticMarkup(
      <CampaignLinkageCard campaign={withInvited} onToast={vi.fn()} onOpenIntake={vi.fn()} />,
    );
    expect(invitedHtml).toContain('已有 1 位已邀约/已确认客户');
    expect(invitedHtml).toContain('预览写入 iCloud 日历');
    expect(invitedHtml).toContain('预览同步 Google 日历');
  });
});
