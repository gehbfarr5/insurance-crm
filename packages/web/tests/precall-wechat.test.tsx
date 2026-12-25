import { Children, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, req } from '../src/api.js';
import { WechatTouchDialog } from '../src/components/WechatTouchDialog.js';
import { copyText } from '../src/lib/format.js';

vi.mock('../src/api.js', async (orig) => {
  const real = await orig<typeof import('../src/api.js')>();
  return {
    ...real,
    req: vi.fn(),
    api: { ...real.api, getCustomer360: vi.fn(), logInteraction: vi.fn(), getCampaigns: vi.fn() },
  };
});

vi.mock('../src/lib/format.js', async (orig) => {
  const real = await orig<typeof import('../src/lib/format.js')>();
  return { ...real, copyText: vi.fn().mockResolvedValue(true) };
});

afterEach(() => vi.resetAllMocks());

function findButton(node: ReactNode, textMatch: string): (() => void) | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean }>(child)) continue;
    if (child.type === 'button' && !child.props.disabled) {
      const rendered = renderToStaticMarkup(child);
      if (rendered.includes(textMatch)) return child.props.onClick;
    }
    const found = findButton(child.props.children, textMatch);
    if (found) return found;
  }
}

function findCheckbox(node: ReactNode): ((e: { target: { checked: boolean } }) => void) | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ type?: string; children?: ReactNode; onChange?: (e: { target: { checked: boolean } }) => void }>(child)) continue;
    if (child.type === 'input' && child.props.type === 'checkbox') return child.props.onChange;
    const found = findCheckbox(child.props.children);
    if (found) return found;
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

const customer = {
  id: '00000000-0000-4000-8000-000000000099',
  name: '测试客户甲',
  gender: '女' as const,
  tags: [] as string[],
  status: 'active' as const,
  primary_phone: '13900009999',
  consecutive_no_answer: 2,
  last_call_outcome: 'no_answer',
};

describe('WechatTouchDialog interactive two-step flow', () => {
  it('copies draft without logging any interaction to CRM', async () => {
    vi.mocked(copyText).mockResolvedValueOnce(true);
    let action: (() => void) | undefined;
    function Probe() {
      action = findButton(
        WechatTouchDialog({ customer, onClose: vi.fn(), onSaved: vi.fn() }),
        '1. 复制话术',
      );
      return null;
    }
    renderToStaticMarkup(<Probe />);
    expect(action).toBeTypeOf('function');
    action?.();
    await flush();
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(api.logInteraction).not.toHaveBeenCalled();
  });

  it('logs missed_call as channel=wechat, outcome=messaged and reads back', async () => {
    const interactionId = '00000000-0000-4000-8000-000000000111';
    vi.mocked(api.logInteraction).mockResolvedValueOnce({
      interaction: { id: interactionId, customer_id: customer.id, channel: 'wechat', outcome: 'messaged' } as never,
    });
    vi.mocked(api.getCustomer360).mockResolvedValueOnce({
      customer,
      policies: [],
      interactions: [{ id: interactionId, customer_id: customer.id, channel: 'wechat', outcome: 'messaged', summary: 'x' }],
      followups: [],
      external_links: [],
      pending_jobs: [],
      open_conflicts: [],
    } as never);

    const onSaved = vi.fn();
    let logBtn: (() => void) | undefined;
    function Probe() {
      logBtn = findButton(
        WechatTouchDialog({ customer, initialScenario: 'missed_call', onClose: vi.fn(), onSaved }),
        '2. 已发微信，留痕',
      );
      return null;
    }
    renderToStaticMarkup(<Probe />);
    expect(logBtn).toBeTypeOf('function');
    logBtn?.();
    await flush();

    expect(api.logInteraction).toHaveBeenCalledTimes(1);
    const [cid, payload] = vi.mocked(api.logInteraction).mock.calls[0]!;
    expect(cid).toBe(customer.id);
    expect(payload.channel).toBe('wechat');
    expect(payload.outcome).toBe('messaged');
    expect(payload.crm_only).toBe(true);
    expect(api.getCustomer360).toHaveBeenCalledWith(customer.id, interactionId);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('logs campaign_invite as outcome=invited', async () => {
    const interactionId = '00000000-0000-4000-8000-000000000112';
    vi.mocked(api.logInteraction).mockResolvedValueOnce({
      interaction: { id: interactionId, customer_id: customer.id, channel: 'wechat', outcome: 'invited' } as never,
    });
    vi.mocked(api.getCustomer360).mockResolvedValueOnce({
      customer,
      policies: [],
      interactions: [{ id: interactionId, customer_id: customer.id, channel: 'wechat', outcome: 'invited', summary: 'x' }],
      followups: [],
      external_links: [],
      pending_jobs: [],
      open_conflicts: [],
    } as never);

    let logBtn: (() => void) | undefined;
    function Probe() {
      logBtn = findButton(
        WechatTouchDialog({ customer, initialScenario: 'campaign_invite', onClose: vi.fn(), onSaved: vi.fn() }),
        '2. 已发微信，留痕',
      );
      return null;
    }
    renderToStaticMarkup(<Probe />);
    logBtn?.();
    await flush();

    expect(vi.mocked(api.logInteraction).mock.calls[0]?.[1].outcome).toBe('invited');
  });

  it('exposes optional 3-day followup toggle and preserves req/followup contract', () => {
    let toggle: ((e: { target: { checked: boolean } }) => void) | undefined;
    function Probe() {
      toggle = findCheckbox(
        WechatTouchDialog({ customer, initialScenario: 'service_check', onClose: vi.fn(), onSaved: vi.fn() }),
      );
      return null;
    }
    renderToStaticMarkup(<Probe />);
    expect(toggle).toBeTypeOf('function');
    expect(req).not.toHaveBeenCalled();
  });
});
