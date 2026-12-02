import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { createDbClient } from '../db/client.js';

const databaseUrl = process.env.CRM_WORKFLOW_TEST_DATABASE;
const actor = { actorType: 'human', actorId: 'human_test' } as const;
const headers = { authorization: 'Bearer synthetic-profile-test' };

describe.skipIf(!databaseUrl)('PostgreSQL customer update transaction', () => {
  let api: Awaited<ReturnType<typeof buildApp>>;
  let pool: ReturnType<typeof createDbClient>['pool'];

  beforeAll(async () => {
    api = await buildApp({
      storage: 'postgres', databaseUrl, authMode: 'bearer',
      agentKeys: { human_test: 'synthetic-profile-test' }, contactBackgroundEnabled: true,
      deliveryIntervalSeconds: 0, remindersAutoSyncIntervalSec: 0,
    });
    pool = createDbClient(databaseUrl!).pool;
  });

  afterAll(async () => {
    await api?.close();
    await pool?.end();
  });

  it('rolls the profile and its iCloud, KJGX and audit records back together and accepts one retry', async () => {
    const created = await api.store.createCustomer({ name: '合成事务客户', address: '旧址', source_type: 'manual' }, actor);
    if (!created.created) throw new Error('合成客户未创建');
    const { id, version } = created.customer;
    await api.store.upsertExternalLink({
      customer_id: id, system: 'icloud_contact', external_id: 'https://fixture.example/card/' + id,
      secondary_key: id, remote_etag: '1', last_synced_hash: null,
      last_synced_payload: { address: '旧址' }, sync_status: 'linked', last_synced_at: null,
    });

    const patch = () => api.app.inject({
      method: 'PATCH', url: '/api/v1/customers/' + id, headers,
      payload: { expected_version: version, address: '新址', enqueue_kjgx_writeback: true },
    });
    const state = async () => (await pool.query(`
      SELECT version, address,
        (SELECT count(*)::int FROM crm_apple_deliveries WHERE work->>'customerId'=$1::text) AS icloud,
        (SELECT count(*)::int FROM kjgx_writeback_jobs WHERE customer_id=$1::uuid) AS kjgx,
        (SELECT count(*)::int FROM audit_logs WHERE entity_id=$1::uuid AND action LIKE '更新客户%') AS audit
      FROM customers WHERE id=$1::uuid
    `, [id])).rows[0];

    const constraint = 'fail_profile_' + id.replaceAll('-', '');
    for (const [table, column] of [['kjgx_writeback_jobs', 'customer_id'], ['audit_logs', 'entity_id']] as const) {
      // Only new rows tied to this generated fixture can fail. Existing and concurrent test data stay valid.
      await pool.query(`ALTER TABLE ${table} ADD CONSTRAINT ${constraint} CHECK (${column} <> '${id}'::uuid) NOT VALID`);
      try {
        expect((await patch()).statusCode).toBe(500);
        expect(await state()).toEqual({ version, address: '旧址', icloud: 0, kjgx: 0, audit: 0 });
      } finally {
        await pool.query(`ALTER TABLE ${table} DROP CONSTRAINT ${constraint}`);
      }
    }

    const retry = await Promise.all([patch(), patch()]);
    expect(retry.map(result => result.statusCode).sort()).toEqual([200, 409]);
    expect(await state()).toEqual({ version: version + 1, address: '新址', icloud: 1, kjgx: 1, audit: 1 });
  });

  it('returns the original KJGX job on concurrent enqueue of the same key', async () => {
    const created = await api.store.createCustomer({ name: '合成并发客户', source_type: 'manual' }, actor);
    if (!created.created) throw new Error('合成客户未创建');
    const input = {
      customer_id: created.customer.id, job_type: 'update_profile' as const,
      payload_target: { address: '合成新址' }, idempotency_key: randomUUID(),
    };
    const jobs = await Promise.all(Array.from({ length: 4 }, () => api.store.enqueueKjgxJob(input, actor)));
    expect(new Set(jobs.map(job => job.id)).size).toBe(1);
    expect(await api.store.listKjgxJobs({ customer_id: input.customer_id })).toHaveLength(1);
  });
});
