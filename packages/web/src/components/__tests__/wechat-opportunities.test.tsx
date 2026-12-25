import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { WechatOpportunitiesPanel } from '../WechatOpportunitiesPanel.js';
import { CampaignsPage } from '../CampaignsPage.js';

describe('WechatOpportunitiesPanel & CampaignsPage integration', () => {
  it('renders safety boundary notice, whitelist button, and status tabs in WechatOpportunitiesPanel', () => {
    const html = renderToStaticMarkup(
      <WechatOpportunitiesPanel active onToast={vi.fn()} onUnauthorized={vi.fn()} />,
    );
    expect(html).toContain('管理监听群');
    expect(html).toContain('立即扫描微信群');
    expect(html).toContain('仅以只读方式读取你明确勾选的业务群');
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
});
