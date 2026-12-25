import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeskCustomer } from '@insurance-crm/shared';
import { buildApp } from '../app.js';

describe('L-03 desk stats, WeChat messaged semantics and objective filters', () => {
  let handle: Awaited<ReturnType<typeof buildApp>>;
  const auth = { authorization: 'Bearer precall-test-key' };

  const desk = async (qs = '') => {
    const res = await handle.app.inject({ method: 'GET', url: `/api/v1/desk/customers?limit=200${qs}`, headers: auth });
    expect(res.statusCode).toBe(200);
    return res.json() as { items: DeskCustomer[]; total: number };
  };

  const createCustomer = async (payload: Record<string, unknown>) => {
    const res = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/customers',
      headers: auth,
      payload,
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string };
  };

  const logInteraction = async (id: string, payload: Record<string, unknown>) => {
    const res = await handle.app.inject({
      method: 'POST',
      url: `/api/v1/customers/${id}/interactions`,
      headers: auth,
      payload,
    });
    expect(res.statusCode).toBe(201);
    return res.json();
  };

  beforeAll(async () => {
    handle = await buildApp({ storage: 'memory', authMode: 'bearer', agentKeys: { human_web: 'precall-test-key' } });
  });

  afterAll(async () => {
    await handle.close();
  });

  it('tracks consecutive_no_answer and filters no_answer_2plus accurately', async () => {
    const cMiss2 = await createCustomer({ name: '连未接甲', primary_phone: '13911110001' });
    const cBroken = await createCustomer({ name: '连未接乙', primary_phone: '13911110002' });

    await logInteraction(cMiss2.id, { channel: 'phone', outcome: 'connected', summary: '早先接通', occurred_at: '2026-12-20T01:00:00Z' });
    await logInteraction(cMiss2.id, { channel: 'phone', outcome: 'no_answer', summary: '未接1', occurred_at: '2026-12-21T01:00:00Z' });
    await logInteraction(cMiss2.id, { channel: 'phone', outcome: 'no_answer', summary: '未接2', occurred_at: '2026-12-22T01:00:00Z' });

    await logInteraction(cBroken.id, { channel: 'phone', outcome: 'no_answer', summary: '未接1', occurred_at: '2026-12-20T01:00:00Z' });
    await logInteraction(cBroken.id, { channel: 'phone', outcome: 'no_answer', summary: '未接2', occurred_at: '2026-12-21T01:00:00Z' });
    await logInteraction(cBroken.id, { channel: 'phone', outcome: 'connected', summary: '接通重置', occurred_at: '2026-12-22T01:00:00Z' });

    const all = await desk();
    expect(all.items.find((i) => i.id === cMiss2.id)?.consecutive_no_answer).toBe(2);
    expect(all.items.find((i) => i.id === cBroken.id)?.consecutive_no_answer).toBe(0);

    const missed = await desk('&call_filter=no_answer_2plus');
    expect(missed.items.some((i) => i.id === cMiss2.id)).toBe(true);
    expect(missed.items.some((i) => i.id === cBroken.id)).toBe(false);
  });

  it('filters wechat_only clients objectively by tag', async () => {
    const cWechat = await createCustomer({ name: '仅微信甲', primary_phone: '13922220001', tags: ['仅微信'] });
    const cNormal = await createCustomer({ name: '常规甲', primary_phone: '13922220002', tags: [] });

    const only = await desk('&call_filter=wechat_only');
    expect(only.items.some((i) => i.id === cWechat.id)).toBe(true);
    expect(only.items.some((i) => i.id === cNormal.id)).toBe(false);
  });

  it('distinguishes one-way WeChat messaged from effective followed_up contact and invitations', async () => {
    const c = await createCustomer({ name: '微信口径甲', primary_phone: '13933330001' });

    await logInteraction(c.id, {
      channel: 'wechat',
      outcome: 'messaged',
      summary: '未接补说明留言',
      occurred_at: '2026-12-23T02:00:00.000Z',
    });

    const afterMsg = (await desk()).items.find((i) => i.id === c.id)!;
    expect(afterMsg.wechat_count).toBe(1);
    expect(afterMsg.last_wechat_at).toBe('2026-12-23T02:00:00.000Z');
    expect(afterMsg.last_contact_at).toBeNull();
    expect(afterMsg.ever_invited).toBe(false);

    await logInteraction(c.id, {
      channel: 'wechat',
      outcome: 'followed_up',
      summary: '客户微信回复方便下周聊',
      occurred_at: '2026-12-24T02:00:00.000Z',
    });

    const afterReply = (await desk()).items.find((i) => i.id === c.id)!;
    expect(afterReply.wechat_count).toBe(2);
    expect(afterReply.last_wechat_at).toBe('2026-12-24T02:00:00.000Z');
    expect(afterReply.last_contact_at).toBe('2026-12-24T02:00:00.000Z');
  });
});
