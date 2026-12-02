import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { createDbClient } from '../db/client.js';
import { RemindersSyncService } from '../services/reminders-sync.js';

const databaseUrl = process.env.CRM_WORKFLOW_TEST_DATABASE;
const stores = databaseUrl ? ['memory', 'postgres'] as const : ['memory'] as const;
const actor = { actorType: 'human', actorId: 'human_test' } as const;
const headers = { authorization: 'Bearer synthetic-visit-test' };

describe.each(stores)('ordinary interaction transaction (%s)', storage => {
  let h: Awaited<ReturnType<typeof buildApp>>;
  let pool: ReturnType<typeof createDbClient>['pool'] | undefined;
  beforeAll(async () => {
    h = await buildApp({ storage, databaseUrl, authMode: 'bearer', agentKeys: { human_test: 'synthetic-visit-test' },
      remindersAutoSyncIntervalSec: 0, deliveryIntervalSeconds: 0, icloudRemindersWriteEnabled: true,
      remindersBridgeUrl: 'http://reminders-fixture.invalid', remindersBridgeToken: 'synthetic-only',
      remindersFetch: async () => { throw new Error('Unexpected synthetic bridge call'); } });
    if (storage === 'postgres') pool = createDbClient(databaseUrl!).pool;
  });
  afterAll(async () => { await h?.close(); await pool?.end(); });

  const createCustomer = async () => {
    const res = await h.store.createCustomer({ name: '合成沟通 ' + randomUUID().slice(0,8) }, actor);
    if (!res.created) throw new Error('Expected a new fixture');
    return res.customer.id;
  };
  const path = (id: string) => '/api/v1/customers/' + id + '/interactions';
  const post = (id: string, payload: object) => h.app.inject({ method: 'POST', url: path(id), headers, payload });
  const payload = () => ({ channel: 'in_person_visit', outcome: 'followed_up', summary: '合成拜访记录',
    request_id: randomUUID(), followup_title: '合成跟进', enqueue_kjgx_visit: true });

  it('reuses one committed interaction, followup and job across concurrent REST/MCP retries and pushes once', async () => {
    const id = await createCustomer();
    const body = payload();
    const hook = vi.spyOn(RemindersSyncService.prototype, 'pushFollowup').mockResolvedValue({ synced: true });
    try {
      const [first, mcp, other] = await Promise.all([post(id, body), h.app.inject({ method: 'POST', url: '/crm-mcp', headers,
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'crm_log_interaction',
          arguments: { customer_id: id, ...body, request_id: body.request_id.toUpperCase() } } } }), post(id, body)]);
      expect([first.statusCode, other.statusCode]).toEqual([201, 201]);
      const result = first.json();
      expect(mcp.json().result.structuredContent).toEqual(result);
      expect(other.json()).toEqual(result);
      expect(result.followup.interaction_id).toBe(result.interaction.id);
      expect(result.kjgx_job.idempotency_key).toBe('visit-' + result.interaction.id);
      expect(hook).toHaveBeenCalledTimes(1);
      expect((await post(id, { ...body, followup_title: '另一事项' })).statusCode).toBe(409);
      expect((await post(await createCustomer(), body)).statusCode).toBe(409);
      const detail = await h.store.getCustomer360(id);
      expect([detail.interactions.length, detail.followups.length, detail.pending_jobs.length]).toEqual([1, 1, 1]);
      expect((await h.store.listAuditLogs(2000)).filter(row => row.entity_id === result.interaction.id)).toHaveLength(1);
      await h.store.deleteInteraction(result.interaction.id, actor);
      expect((await post(id, body)).statusCode).toBe(409);
      expect((await h.store.getCustomer360(id)).interactions).toHaveLength(0);
      expect(hook).toHaveBeenCalledTimes(1);
    } finally { hook.mockRestore(); }
  });

  it('preserves distinct deliberate entries from legacy clients without request IDs', async () => {
    const id = await createCustomer();
    const body = { channel: 'wechat', outcome: 'followed_up', summary: '合成重复原文' };
    const first = await post(id, body);
    const second = await post(id, body);
    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(first.json().interaction.id).not.toBe(second.json().interaction.id);
  });

  it.skipIf(storage !== 'postgres')('rolls back the whole write when the followup, job, audit, or receipt fails', async () => {
    const id = await createCustomer();
    const body = payload();
    const db = pool!;
    const counts = async () => (await db.query(`
      SELECT (SELECT count(*)::int FROM interactions WHERE customer_id=$1::uuid) AS interactions,
        (SELECT count(*)::int FROM followups WHERE customer_id=$1::uuid) AS followups,
        (SELECT count(*)::int FROM kjgx_writeback_jobs WHERE customer_id=$1::uuid) AS jobs,
        (SELECT count(*)::int FROM audit_logs WHERE entity_type='interaction' AND metadata->>'customer_id'=$1::text) AS audits,
        (SELECT count(*)::int FROM crm_interaction_receipts WHERE request_id=$2::uuid) AS receipts
    `, [id, body.request_id])).rows[0];
    const name = 'fail_interaction_' + id.replaceAll('-', '');
    const failures = [
      ['followups', `customer_id <> '${id}'::uuid`],
      ['kjgx_writeback_jobs', `customer_id <> '${id}'::uuid`],
      ['audit_logs', `entity_type <> 'interaction' OR metadata->>'customer_id' <> '${id}'`],
      ['crm_interaction_receipts', `request_id <> '${body.request_id}'::uuid`],
    ];
    const hook = vi.spyOn(RemindersSyncService.prototype, 'pushFollowup').mockResolvedValue({ synced: true });
    try {
      for (const [table, check] of failures) {
        await db.query(`ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${check}) NOT VALID`);
        try {
          expect((await post(id, body)).statusCode).toBe(500);
          expect(await counts()).toEqual({ interactions: 0, followups: 0, jobs: 0, audits: 0, receipts: 0 });
        } finally { await db.query(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`); }
      }
      expect(hook).not.toHaveBeenCalled();
      expect((await post(id, body)).statusCode).toBe(201);
      expect(await counts()).toEqual({ interactions: 1, followups: 1, jobs: 1, audits: 1, receipts: 1 });
      expect(hook).toHaveBeenCalledTimes(1);
    } finally { hook.mockRestore(); }
  });
});
