import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { DEMO_IDS } from '../services/seed-demo.js';

describe('MUSE phone intake through MCP and REST', () => {
  const headers = { authorization: 'Bearer test-muse-call-intake' };
  const reminders = vi.fn(async () => new Response(null, { status: 500 }));
  const previewUrl = '/api/v1/interactions/call-intake/preview';
  const occurredAt = '2026-11-30T16:05:21+08:00';
  const utcOccurredAt = '2026-11-30T08:05:21.000Z';
  let handle: Awaited<ReturnType<typeof buildApp>>;
  let customerId: string;

  const callMcp = (name: string, args: Record<string, unknown>) => handle.app.inject({
    method: 'POST',
    url: '/crm-mcp',
    headers,
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });

  beforeEach(async () => {
    reminders.mockClear();
    handle = await buildApp({
      storage: 'memory',
      authMode: 'bearer',
      agentKeys: { muse: 'test-muse-call-intake' },
      icloudRemindersWriteEnabled: true,
      remindersBridgeUrl: 'http://reminders-fixture.invalid',
      remindersBridgeToken: 'test-bridge',
      remindersAutoSyncIntervalSec: 0,
      remindersFetch: reminders,
    });
    const created = await handle.store.createCustomer({
      name: '合成通话测试',
      primary_phone: '13900007779',
      phones: [{ value: '+86 139-0000-7788', label: 'mobile', is_primary: false }],
    }, { actorId: 'muse', actorType: 'agent' });
    if (!created.created) throw new Error('Expected a new synthetic customer');
    customerId = created.customer.id;
  });

  afterEach(async () => {
    await handle.close();
  });

  it('advertises call time, event association and source ID on the MCP tools', async () => {
    const response = await handle.app.inject({
      method: 'POST', url: '/crm-mcp', headers,
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    const tools = response.json().result.tools as Array<{ name: string; inputSchema: unknown }>;
    expect(tools).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'crm_preview_call_intake',
        inputSchema: expect.objectContaining({ required: ['phone', 'occurred_at'] }),
      }),
      expect.objectContaining({
        name: 'crm_log_interaction',
        inputSchema: expect.objectContaining({ properties: expect.objectContaining({
          occurred_at: expect.any(Object), campaign_id: expect.any(Object), source_call_id: expect.any(Object),
        }) }),
      }),
    ]));
  });

  it('uses exact alternate-phone matching, exposes only a narrow preview, and validates time zones', async () => {
    const body = { phone: '13900007788', occurred_at: occurredAt };
    const response = await handle.app.inject({ method: 'POST', url: previewUrl, headers, payload: body });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ready' });
    expect(response.json().customer).toEqual({ id: customerId, name: '合成通话测试' });
    const unauthenticated = await handle.app.inject({ method: 'POST', url: previewUrl, payload: body });
    expect(unauthenticated.statusCode).toBe(401);

    const invalid = await callMcp('crm_preview_call_intake', { ...body, occurred_at: '2026-11-30T16:05:21' });
    expect(invalid.json().result.isError).toBe(true);
    expect(JSON.parse(invalid.json().result.content[0].text).error).toBe('INVALID_INPUT');
    const unmatched = await callMcp('crm_preview_call_intake', { ...body, phone: '13900007785' });
    expect(unmatched.json().result.structuredContent.status).toBe('needs_review');
    expect((await handle.store.getCustomer360(customerId)).interactions).toHaveLength(0);
  });

  it('reuses the first write across MCP and REST and reports conflicting payloads', async () => {
    const sourceCallId = 'ea6e174f-62d4-4004-a6b7-6ad45614af45';
    const args = {
      customer_id: customerId,
      channel: 'phone',
      outcome: 'invited',
      campaign_id: DEMO_IDS.campaign1,
      summary: '合成邀约接通，待确认。',
      occurred_at: occurredAt,
      source_call_id: sourceCallId,
    };
    const [result, replay] = await Promise.all([
      callMcp('crm_log_interaction', args),
      handle.app.inject({
        method: 'POST', url: `/api/v1/customers/${customerId}/interactions`, headers,
        payload: { ...args, occurred_at: utcOccurredAt },
      }),
    ]);
    const first = result.json().result.structuredContent.interaction;
    expect(replay.statusCode).toBe(201);
    expect(replay.json().interaction.id).toBe(first.id);
    expect(first.campaign_id).toBe(DEMO_IDS.campaign1);
    expect(Date.parse(first.occurred_at)).toBe(Date.parse(utcOccurredAt));
    expect((await handle.store.getCustomer360(customerId)).interactions).toHaveLength(1);

    const preview = await callMcp('crm_preview_call_intake', {
      phone: '13900007788', occurred_at: occurredAt, source_call_id: sourceCallId,
    });
    expect(preview.json().result.structuredContent).toMatchObject({
      status: 'already_recorded', interaction: { id: first.id },
    });
    const conflict = await handle.app.inject({
      method: 'POST', url: `/api/v1/customers/${customerId}/interactions`, headers,
      payload: { ...args, summary: '修改已记录通话的内容。' },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toBe('CONFLICT');
    expect(reminders).not.toHaveBeenCalled();
  });

  it('requires review at minute precision and finds a unique exact-second legacy interaction', async () => {
    const insert = await callMcp('crm_log_interaction', {
      customer_id: customerId, channel: 'phone', outcome: 'connected',
      summary: '无来源标识的合成旧通话。', occurred_at: '2026-11-30T17:01:09+08:00',
    });
    const legacyId = insert.json().result.structuredContent.interaction.id;
    expect(legacyId).toEqual(expect.any(String));

    const preview = await callMcp('crm_preview_call_intake', {
      phone: '13900007788', occurred_at: '2026-11-30T17:01:00+08:00',
    });
    const minute = preview.json().result.structuredContent;
    expect(minute.status).toBe('needs_review');
    expect(minute.candidates).toHaveLength(1);
    expect(minute.candidates[0]).toMatchObject({ id: legacyId });
    expect(minute.candidates[0]).not.toHaveProperty('summary');

    const exact = await callMcp('crm_preview_call_intake', {
      phone: '13900007788', occurred_at: '2026-11-30T09:01:09Z', time_precision: 'second',
    });
    expect(exact.json().result.structuredContent).toMatchObject({
      status: 'already_recorded', interaction: { id: legacyId },
    });
  });

  it('requires a zoned phone timestamp and rejects side effects for keyed writes', async () => {
    const args = {
      customer_id: customerId, channel: 'phone', outcome: 'connected',
      occurred_at: '2026-11-30T18:55:21+08:00', summary: '合成通话。',
      source_call_id: 'fb984f13-57d8-4cd2-a8e0-5e029305d6ef',
    };
    for (const overrides of [
      { occurred_at: undefined },
      { channel: 'wechat' },
      { followup_title: '多余提醒' },
      { enqueue_kjgx_visit: true },
    ]) {
      const response = await callMcp('crm_log_interaction', { ...args, ...overrides });
      expect(response.json().result.isError).toBe(true);
      expect(JSON.parse(response.json().result.content[0].text).error).toBe('INVALID_INPUT');
    }
    expect((await handle.store.getCustomer360(customerId)).followups).toHaveLength(0);
    expect(reminders).not.toHaveBeenCalled();
  });

  it('keeps a deleted keyed interaction from being recreated on replay', async () => {
    const args = {
      customer_id: customerId, channel: 'phone', outcome: 'connected',
      occurred_at: occurredAt, summary: '合成通话重发测试。',
      source_call_id: 'da182b0d-55a9-4f81-9b84-1d93716ff763',
    };
    const inserted = await callMcp('crm_log_interaction', args);
    const id = inserted.json().result.structuredContent.interaction.id;
    const deleted = await handle.app.inject({ method: 'DELETE', url: `/api/v1/interactions/${id}`, headers });
    expect(deleted.statusCode).toBe(200);
    const replay = await callMcp('crm_log_interaction', args);
    expect(replay.json().result.isError).toBe(true);
    expect(JSON.parse(replay.json().result.content[0].text).error).toBe('CONFLICT');
    expect((await handle.store.getCustomer360(customerId)).interactions).toHaveLength(0);
  });
});
