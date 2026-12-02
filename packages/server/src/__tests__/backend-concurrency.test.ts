import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { createDbClient } from '../db/client.js';
import { KjgxDirectApiClient } from '../services/kjgx-api-client.js';

const databaseUrl = process.env.CRM_CONCURRENCY_TEST_DATABASE;
const actor = { actorType:'human', actorId:'human_test' } as const;
const headers = { authorization:'Bearer synthetic-concurrency-test' };

describe.skipIf(!databaseUrl)('PostgreSQL concurrent edits and KJGX dispatch', () => {
  let h: Awaited<ReturnType<typeof buildApp>>;
  let pool: ReturnType<typeof createDbClient>['pool'];
  beforeAll(async () => {
    h = await buildApp({storage:'postgres',databaseUrl,authMode:'bearer',
      agentKeys:{human_test:'synthetic-concurrency-test'},expectedBundleHash:'test-gate',
      remindersAutoSyncIntervalSec:0,deliveryIntervalSeconds:0});
    pool = createDbClient(databaseUrl!).pool;
  });
  afterAll(async () => { await h?.close(); await pool?.end(); });

  const customer = async () => {
    const r = await h.store.createCustomer({name:'合成并发客户'},actor);
    if (!r.created) throw new Error('Fixture customer was not created');
    return r.customer;
  };
  const request = (method: 'POST' | 'PATCH', path: string, payload: object) =>
    h.app.inject({method,url:'/api/v1'+path,headers,payload});
  const enqueue = (customer_id: string) => h.store.enqueueKjgxJob({
    customer_id,job_type:'create_customer',auto_approve:true,idempotency_key:randomUUID(),payload_target:{},
  },actor);
  const claim = (deviceId: string) => request('POST','/kjgx/worker/claim',{deviceId,appVersion:'fixture',bundleHash:'test-gate'});

  it('keeps liveness distinct from the live PostgreSQL schema and bounds lock waits', async () => {
    const ready = () => h.app.inject({url:'/ready'});
    expect((await ready()).json()).toMatchObject({ok:true,storage:'postgres'});
    await pool.query('ALTER TABLE customers RENAME TO readiness_test_customers');
    try {
      const living = await h.app.inject({url:'/health'});
      expect(living.statusCode).toBe(200);
      const unavailable = await ready();
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.json()).toMatchObject({ok:false,storage:'postgres'});
      expect(unavailable.body).not.toContain('customers');
    } finally {
      await pool.query('ALTER TABLE readiness_test_customers RENAME TO customers');
    }
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE customers IN ACCESS EXCLUSIVE MODE');
      const start = performance.now();
      expect((await ready()).statusCode).toBe(503);
      expect(performance.now()-start).toBeLessThan(2500);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    expect((await ready()).statusCode).toBe(200);
  });

  it('keeps two independent edits and rejects the stale customer-facing version', async () => {
    const c = await customer();
    const original = await h.store.upsertFollowup({customer_id:c.id,title:'原标题'},actor);
    const path = '/followups/'+original.id;
    const blocker = await pool.connect();
    const patches: Array<PromiseLike<unknown>> = [];
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM followups WHERE id=$1 FOR UPDATE',[original.id]);
      const a = Promise.resolve(request('PATCH',path,{title:'新标题'}));
      const b = Promise.resolve(request('PATCH',path,{notes:'新的跟进备注',priority:'high',due_at:null}));
      patches.push(a,b);
      await vi.waitFor(async () => {
        const {rows} = await pool.query<{total:number}>(`SELECT count(*)::int AS total FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE 'update "followups"%'`);
        expect(rows[0]?.total).toBe(2);
      });
      await blocker.query('COMMIT');
      expect((await Promise.all([a,b])).map(r=>r.statusCode)).toEqual([200,200]);
      const updated = await h.store.getFollowup(original.id);
      expect(updated).toMatchObject({title:'新标题',notes:'新的跟进备注',priority:'high',due_at:null,version:original.version+2});
      const stale = await request('PATCH',path,{expected_version:original.version,status:'done'});
      expect(stale.statusCode).toBe(409);
      expect(stale.json().latest).toMatchObject({version:updated.version,title:'新标题'});
    } finally {
      await blocker.query('ROLLBACK');
      await Promise.allSettled(patches);
      blocker.release();
    }
  });

  it('allows only one concurrent worker to claim and accepts its exact completion once', async () => {
    const c = await customer();
    const job = await enqueue(c.id);
    const responses = await Promise.all(Array.from({length:8},(_,index)=>claim('fixture-worker-'+index)));
    expect(responses.map(r=>r.statusCode)).toEqual(Array(8).fill(200));
    const received = responses.flatMap(r=>r.json().job ? [r.json().job] : []);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({id:job.id,attempts:1,execution_status:'claimed'});
    const deviceId = received[0].assigned_device as string;
    const receipt = {assigned_device:deviceId,attempts:1,route_result:'SYNTHETIC',
      edit_page_seen:true,customer_name_seen:true,readback_matched:true,app_result:{addcustomerId:'fixture-id'}};
    const complete = (overrides={}) => request('POST','/kjgx/worker/complete',{jobId:job.id,deviceId,receipt,...overrides});
    expect((await complete({deviceId:'fixture-other'})).statusCode).toBe(409);
    expect((await complete({receipt:{...receipt,attempts:2}})).statusCode).toBe(409);
    expect((await request('POST','/kjgx/jobs/'+job.id+'/reject',{})).statusCode).toBe(409);

    await pool.query(`ALTER TABLE audit_logs ADD CONSTRAINT fail_claim_completion CHECK
      (entity_id <> '${job.id}'::uuid OR after_state->>'execution_status' <> 'succeeded') NOT VALID`);
    try {
      expect((await complete()).statusCode).toBe(500);
      expect(await h.store.getKjgxJob(job.id)).toMatchObject({execution_status:'claimed',attempts:1,receipt:null});
      expect((await h.store.getCustomer360(c.id)).customer).toMatchObject({kjgx_db_customer_id:null,version:c.version});
    } finally {
      await pool.query('ALTER TABLE audit_logs DROP CONSTRAINT fail_claim_completion');
    }
    const both = await Promise.all([complete(),complete()]);
    expect(both.map(r=>r.statusCode)).toEqual([200,200]);
    expect(both[0].json()).toEqual(both[1].json());
    expect((await complete({receipt:{...receipt,readback_matched:false}})).statusCode).toBe(409);
    const audits = await pool.query<{status:string}>(`
      SELECT after_state->>'execution_status' AS status FROM audit_logs WHERE entity_id=$1 ORDER BY created_at`,[job.id]);
    expect(audits.rows.map(row=>row.status)).toEqual(['claimed','succeeded']);
    expect((await h.store.getCustomer360(c.id)).customer).toMatchObject({kjgx_db_customer_id:'fixture-id',version:c.version+1});
  });

  it('uses the same claim for the direct API and the device worker', async () => {
    const c = await customer();
    const job = await enqueue(c.id);
    await request('POST','/kjgx/worker/heartbeat',{deviceId:'fixture-direct-session',appVersion:'fixture',
      bundleHash:'test-gate',sessionToken:'synthetic-session',empNoAes:'synthetic-employee'});
    const read = h.store.getDecryptedIdMap.bind(h.store);
    const preflight = vi.spyOn(h.store,'getDecryptedIdMap').mockImplementationOnce(async ids => {
      const worker = await claim('fixture-competing-worker');
      expect(worker.json().job).toMatchObject({id:job.id,attempts:1});
      return read(ids);
    });
    const callProvider = vi.spyOn(KjgxDirectApiClient.prototype,'executeWritebackJob')
      .mockRejectedValue(new Error('Unexpected dispatch to the fixture provider'));
    try {
      expect((await request('POST','/kjgx/jobs/'+job.id+'/execute',{})).statusCode).toBe(409);
      expect(callProvider).not.toHaveBeenCalled();
      expect(await h.store.getKjgxJob(job.id)).toMatchObject({execution_status:'claimed',attempts:1,
        assigned_device:'fixture-competing-worker'});
    } finally { preflight.mockRestore(); callProvider.mockRestore(); }
  });
});
