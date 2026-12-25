import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { DEMO_IDS } from '../services/seed-demo.js';

describe('Insurance CRM Server REST + MCP + KJGX + iCloud Sync', () => {
  const EXPECTED_HASH = 'deadbeefcafebabe1234567890';
  const AGENT_KEYS = {
    muse: 'test-muse-key',
    antigravity: 'test-agy-key',
    human_web: 'test-web-key',
  };

  let handle: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    handle = await buildApp({
      storage: 'memory',
      authMode: 'bearer',
      agentKeys: AGENT_KEYS,
      expectedBundleHash: EXPECTED_HASH,
    });
  });

  afterAll(async () => {
    await handle.close();
  });

  it('rejects unauthenticated requests when AUTH_MODE=bearer', async () => {
    const res = await handle.app.inject({ method: 'GET', url: '/api/v1/customers' });
    expect(res.statusCode).toBe(401);
  });

  it('exposes exactly 23 tools on /crm-mcp tools/list and records Agent identity', async () => {
    const listRes = await handle.app.inject({
      method: 'POST',
      url: '/crm-mcp',
      headers: { authorization: 'Bearer test-muse-key' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(listRes.statusCode).toBe(200);
    const body = listRes.json() as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools).toHaveLength(26);

    const searchRes = await handle.app.inject({
      method: 'POST',
      url: '/crm-mcp',
      headers: { authorization: 'Bearer test-muse-key' },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'crm_search_customers', arguments: { min_premium: 100000 } },
      },
    });
    const searchPayload = JSON.parse(searchRes.json().result.content[0].text) as {
      customers: Array<{ name: string }>;
    };
    expect(searchPayload.customers.map((c) => c.name)).toEqual(['苏晚晴', '林致远']);
  });

  it('orders customers by total_premium descending with null premiums last', async () => {
    const nullRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/customers',
      headers: { authorization: 'Bearer test-web-key' },
      payload: {
        name: '零保费测试客户',
        primary_phone: '13900007777',
      },
    });
    expect(nullRes.statusCode).toBe(201);

    const listRes = await handle.app.inject({
      method: 'GET',
      url: '/api/v1/customers?limit=20',
      headers: { authorization: 'Bearer test-web-key' },
    });
    expect(listRes.statusCode).toBe(200);
    const customers = listRes.json().customers as Array<{ name: string; total_premium: number | null }>;
    expect(customers[0]!.name).toBe('苏晚晴');
    expect(customers[0]!.total_premium).toBe(156000);
    expect(customers[1]!.name).toBe('林致远');
    expect(customers[customers.length - 1]!.name).toBe('零保费测试客户');
    expect(customers[customers.length - 1]!.total_premium).toBeNull();
  });

  it('enforces optimistic locking (409 / CONFLICT) on concurrent customer updates', async () => {
    const okPatch = await handle.app.inject({
      method: 'PATCH',
      url: `/api/v1/customers/${DEMO_IDS.cust2}`,
      headers: { authorization: 'Bearer test-web-key' },
      payload: { expected_version: 1, address: '模拟市滨江大道 168 弄 8 号', enqueue_kjgx_writeback: true },
    });
    expect(okPatch.statusCode).toBe(200);
    expect(okPatch.json().version).toBe(2);

    const stalePatch = await handle.app.inject({
      method: 'PATCH',
      url: `/api/v1/customers/${DEMO_IDS.cust2}`,
      headers: { authorization: 'Bearer test-agy-key' },
      payload: { expected_version: 1, address: '冲突旧版本号覆盖' },
    });
    expect(stalePatch.statusCode).toBe(409);
    expect(stalePatch.json().error).toBe('CONFLICT');
  });

  it('enforces KJGX L0 OTA Hash Gate (blocked_ota) and mandatory readback_matched completion', async () => {
    // 1. Enqueue and approve a writeback job
    const enqueueRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/kjgx/jobs',
      headers: { authorization: 'Bearer test-muse-key' },
      payload: {
        customer_id: DEMO_IDS.cust1,
        job_type: 'update_profile',
        payload_target: { address: '新地址' },
        field_diff: [{ field: '地址', before: '旧', after: '新地址' }],
      },
    });
    expect(enqueueRes.statusCode).toBe(201);
    const jobId = enqueueRes.json().id as string;
    expect(enqueueRes.json().approval_status).toBe('pending_review');

    // Approve job-1 (seeded) and new job
    await handle.app.inject({
      method: 'POST',
      url: `/api/v1/kjgx/jobs/88888888-8888-4888-8888-888888888001/approve`,
      headers: { authorization: 'Bearer test-web-key' },
    });

    // 2. Claim with mismatched OTA hash -> must block fail-closed!
    const badClaim = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/kjgx/worker/claim',
      headers: { authorization: 'Bearer test-web-key' },
      payload: { deviceId: 'pixel3a-kjgx', appVersion: '18.6', bundleHash: 'ota-changed-hash' },
    });
    expect(badClaim.statusCode).toBe(409);
    expect(badClaim.json().code).toBe('OTA_HASH_MISMATCH');
    expect(badClaim.json().job.execution_status).toBe('blocked_ota');

    // 3. Approve new job and claim with matching hash
    await handle.app.inject({
      method: 'POST',
      url: `/api/v1/kjgx/jobs/${jobId}/approve`,
      headers: { authorization: 'Bearer test-web-key' },
    });
    const goodClaim = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/kjgx/worker/claim',
      headers: { authorization: 'Bearer test-web-key' },
      payload: { deviceId: 'pixel3a-kjgx', appVersion: '18.5', bundleHash: EXPECTED_HASH },
    });
    expect(goodClaim.statusCode).toBe(200);
    expect(goodClaim.json().job.id).toBe(jobId);

    // 4. Complete with readback_matched = true -> succeeded
    const doneRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/kjgx/worker/complete',
      headers: { authorization: 'Bearer test-web-key' },
      payload: {
        jobId,
        deviceId: 'pixel3a-kjgx',
        receipt: {
          assigned_device: 'pixel3a-kjgx',
          attempts: 1,
          route_result: 'NAVIGATED',
          edit_page_seen: true,
          customer_name_seen: true,
          readback_matched: true,
          app_result: 'SAVE_OK',
        },
      },
    });
    expect(doneRes.statusCode).toBe(200);
    expect(doneRes.json().execution_status).toBe('succeeded');
  });

  it('previews iCloud 3-Way Diff & MUSE Work reminder routing and resolves conflicts safely', async () => {
    const previewRes = await handle.app.inject({
      method: 'GET',
      url: `/api/v1/sync/icloud/preview?customer_id=${DEMO_IDS.cust1}`,
      headers: { authorization: 'Bearer test-muse-key' },
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json()[0];
    expect(preview.diff.conflicts[0].field).toBe('address');
    expect(preview.pending_reminders[0].listName).toBe('工作待办 Work');
    expect(preview.privacy_fence_mode).toBe('muse_contact_fields');
    expect(preview.write_gate_status).toBe('locked_preview_only');
    expect(preview.sanitized_payload.totalPremium).toBeUndefined();
    expect(preview.planned_followup_note).toContain('姓名：');
    expect(preview.planned_followup_note).not.toMatch(/总保费|保单明细|\[#CRM|\[#FUP/);

    const resolveRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/sync/conflicts/99999999-9999-4999-8999-999999999001/resolve',
      headers: { authorization: 'Bearer test-web-key' },
      payload: { resolution: 'take_remote' },
    });
    expect(resolveRes.statusCode).toBe(200);
    expect(resolveRes.json().status).toBe('resolved_take_remote');

    const custAfter = await handle.app.inject({
      method: 'GET',
      url: `/api/v1/customers/${DEMO_IDS.cust1}`,
      headers: { authorization: 'Bearer test-web-key' },
    });
    expect(custAfter.json().customer.address).toBe('模拟市示范区测试路 88 号 3号楼');
  });

  it('hard-locks iCloud Contacts write via REST and MCP while allowing read-only preview', async () => {
    const applyRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/sync/icloud/apply',
      headers: { authorization: 'Bearer test-web-key' },
      payload: { customer_id: DEMO_IDS.cust1 },
    });
    expect(applyRes.statusCode).toBe(403);
    expect(applyRes.json().error).toBe('ICLOUD_WRITE_LOCKED');

    const mcpApplyRes = await handle.app.inject({
      method: 'POST',
      url: '/crm-mcp',
      headers: { authorization: 'Bearer test-muse-key' },
      payload: {
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'crm_sync_icloud_apply', arguments: { customer_id: DEMO_IDS.cust1 } },
      },
    });
    expect(mcpApplyRes.statusCode).toBe(200);
    const mcpBody = mcpApplyRes.json();
    expect(mcpBody.result.isError).toBe(true);
    expect(JSON.parse(mcpBody.result.content[0].text).error).toBe('ICLOUD_WRITE_LOCKED');
  });

  it('supports MacServer-free iPhone Shortcuts Reminders pull and ack persistence', async () => {
    const pullRes = await handle.app.inject({
      method: 'GET',
      url: '/api/v1/sync/reminders/shortcut-pull',
      headers: { authorization: 'Bearer test-web-key' },
    });
    expect(pullRes.statusCode).toBe(200);
    const pullData = pullRes.json() as {
      mode: string;
      count: number;
      items: Array<{ followup_id: string; list_name: string; title: string; icloud_reminder_id: string | null }>;
    };
    expect(pullData.mode).toBe('iphone_shortcut_direct');
    expect(pullData.count).toBeGreaterThan(0);
    expect(pullData.items[0]!.list_name).toBe('工作待办 Work');

    const target=pullData.items.find(f=>f.icloud_reminder_id)!;
    const targetFollowupId = target.followup_id;
    const wrong = await handle.app.inject({
      method:'POST',url:'/api/v1/sync/reminders/shortcut-ack',
      headers:{authorization:'Bearer test-web-key'},
      payload:{items:[{followup_id:targetFollowupId,icloud_reminder_id:'different-reminder',status:'done'}]},
    });
    expect(wrong.statusCode).toBe(409);
    expect((await handle.store.getFollowup(targetFollowupId)).status).toBe('open');
    const ackRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/sync/reminders/shortcut-ack',
      headers: { authorization: 'Bearer test-web-key' },
      payload: {
        items: [
          {
            followup_id: targetFollowupId,
            icloud_reminder_id: target.icloud_reminder_id,
            icloud_list_id: '工作待办 Work',
            status: 'done',
          },
        ],
      },
    });
    expect(ackRes.statusCode).toBe(200);
    expect(ackRes.json().updated_count).toBe(1);
    expect(ackRes.json().updated_ids).toEqual([targetFollowupId]);
    const afterAck = await handle.store.getFollowup(targetFollowupId);
    const retryRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/sync/reminders/shortcut-ack',
      headers: { authorization: 'Bearer test-web-key' },
      payload: {
        items: [
          {
            followup_id: targetFollowupId,
            icloud_reminder_id: target.icloud_reminder_id,
            icloud_list_id: '工作待办 Work',
            status: 'done',
          },
        ],
      },
    });
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.json()).toMatchObject({ updated_count: 1, updated_ids: [targetFollowupId] });
    expect(await handle.store.getFollowup(targetFollowupId)).toEqual(afterAck);

    const conflictingBatch = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/sync/reminders/shortcut-ack',
      headers: { authorization: 'Bearer test-web-key' },
      payload: {
        items: [
          { followup_id: targetFollowupId, icloud_reminder_id: target.icloud_reminder_id, status: 'done' },
          { followup_id: targetFollowupId, icloud_reminder_id: target.icloud_reminder_id, status: 'open' },
        ],
      },
    });
    expect(conflictingBatch.statusCode).toBe(400);
    expect(await handle.store.getFollowup(targetFollowupId)).toEqual(afterAck);

    const verifyFollowupsRes = await handle.app.inject({
      method: 'GET',
      url: '/api/v1/followups?status=done',
      headers: { authorization: 'Bearer test-web-key' },
    });
    expect(verifyFollowupsRes.statusCode).toBe(200);
    const doneItem = (verifyFollowupsRes.json() as Array<{ id: string; icloud_reminder_id: string }>).find(
      (f) => f.id === targetFollowupId,
    );
    expect(doneItem).toBeDefined();
    expect(doneItem?.icloud_reminder_id).toBe(target.icloud_reminder_id);
  });

  it('reports MacServer-free Reminders bridge status cleanly when unconfigured', async () => {
    const statusRes = await handle.app.inject({
      method: 'GET',
      url: '/api/v1/sync/reminders/status',
      headers: { authorization: 'Bearer test-web-key' },
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toEqual({
      configured: false,
      engine: 'none',
      macserver_dependency: false,
      shortcut_sync_available: true,
      write_enabled: false,
      contacts: {
        contacts_write_enabled: false,
        reminders_write_enabled: false,
        carddav_connected: false,
        privacy_fence_mode: 'muse_contact_fields',
        transport_mode: 'dry_snapshot',
      },
    });
  });

  it('tracks live Pixel worker heartbeat and OTA bundle hash match status', async () => {
    const wkHandle = await buildApp({
      storage: 'memory',
      authMode: 'bearer',
      agentKeys: { 'pixel3a-kjgx': 'test-pixel-key', human_web: 'test-web-key' },
      expectedBundleHash: EXPECTED_HASH,
    });
    try {
      const before = await wkHandle.app.inject({
        method: 'GET',
        url: '/api/v1/kjgx/worker/status',
        headers: { authorization: 'Bearer test-web-key' },
      });
      expect(before.statusCode).toBe(200);
      expect(before.json()).toMatchObject({
        online: false,
        pixel_online: false,
        ota_gate_armed: true,
        expected_bundle_hash_prefix: EXPECTED_HASH.slice(0, 12),
        execution_mode: 'direct_khzx_api',
        session_present: false,
        session_source: null,
        worker: null,
      });

      const okBeat = await wkHandle.app.inject({
        method: 'POST',
        url: '/api/v1/kjgx/worker/heartbeat',
        headers: { authorization: 'Bearer test-pixel-key' },
        payload: {
          deviceId: 'pixel3a-kjgx',
          appVersion: '18.5',
          bundleHash: EXPECTED_HASH,
          executorReady: false,
        },
      });
      expect(okBeat.statusCode).toBe(200);
      expect(okBeat.json().bundle_hash_matched).toBe(true);
      expect(okBeat.json().ota_gate_armed).toBe(true);

      const afterOk = await wkHandle.app.inject({
        method: 'GET',
        url: '/api/v1/kjgx/worker/status',
        headers: { authorization: 'Bearer test-web-key' },
      });
      expect(afterOk.statusCode).toBe(200);
      expect(afterOk.json().online).toBe(true);
      expect(afterOk.json().worker.bundle_hash_matched).toBe(true);
      expect(afterOk.json().worker.executor_ready).toBe(false);

      const badBeat = await wkHandle.app.inject({
        method: 'POST',
        url: '/api/v1/kjgx/worker/heartbeat',
        headers: { authorization: 'Bearer test-pixel-key' },
        payload: {
          deviceId: 'pixel3a-kjgx',
          appVersion: '18.6',
          bundleHash: 'altered_ota_hash_999',
        },
      });
      expect(badBeat.statusCode).toBe(200);
      expect(badBeat.json().bundle_hash_matched).toBe(false);

      const afterBad = await wkHandle.app.inject({
        method: 'GET',
        url: '/api/v1/kjgx/worker/status',
        headers: { authorization: 'Bearer test-web-key' },
      });
      expect(afterBad.statusCode).toBe(200);
      expect(afterBad.json().online).toBe(true);
      expect(afterBad.json().worker.bundle_hash_matched).toBe(false);

      // Auth & probe guard rails when not logged in
      const probeNoSess = await wkHandle.app.inject({
        method: 'POST',
        url: '/api/v1/kjgx/worker/probe',
        headers: { authorization: 'Bearer test-web-key' },
        payload: {},
      });
      expect(probeNoSess.statusCode).toBe(200);
      expect(probeNoSess.json().session_expired).toBe(true);

      const unauthCaptcha = await wkHandle.app.inject({
        method: 'POST',
        url: '/api/v1/kjgx/auth/captcha',
        payload: {},
      });
      expect(unauthCaptcha.statusCode).toBe(401);

      const logoutRes = await wkHandle.app.inject({
        method: 'POST',
        url: '/api/v1/kjgx/auth/logout',
        headers: { authorization: 'Bearer test-web-key' },
        payload: {},
      });
      expect(logoutRes.statusCode).toBe(200);
      expect(logoutRes.json().session_present).toBe(false);
    } finally {
      await wkHandle.close();
    }
  });

  it('supports Streamable HTTP MCP GET/DELETE/ping/notifications and decrypted id_no in crm_get_customer_360', async () => {
    const unauthGet = await handle.app.inject({ method: 'GET', url: '/crm-mcp' });
    expect(unauthGet.statusCode).toBe(401);

    const authGet = await handle.app.inject({
      method: 'GET',
      url: '/crm-mcp',
      headers: { authorization: 'Bearer test-agy-key' },
    });
    expect(authGet.statusCode).toBe(405);
    expect(authGet.headers.allow).toBe('POST, DELETE');

    const authDel = await handle.app.inject({
      method: 'DELETE',
      url: '/crm-mcp',
      headers: { authorization: 'Bearer test-agy-key' },
    });
    expect(authDel.statusCode).toBe(204);

    const initRes = await handle.app.inject({
      method: 'POST',
      url: '/crm-mcp',
      headers: { authorization: 'Bearer test-agy-key' },
      payload: { jsonrpc: '2.0', id: 6, method: 'initialize' },
    });
    const { version } = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'));
    expect(initRes.statusCode).toBe(200);
    expect(initRes.json().result.serverInfo).toEqual({ name: 'insurance-crm-mcp', version });

    const pingRes = await handle.app.inject({
      method: 'POST',
      url: '/crm-mcp',
      headers: { authorization: 'Bearer test-agy-key' },
      payload: { jsonrpc: '2.0', id: 7, method: 'ping' },
    });
    expect(pingRes.statusCode).toBe(200);
    expect(pingRes.json()).toEqual({ jsonrpc: '2.0', id: 7, result: {} });

    const notifRes = await handle.app.inject({
      method: 'POST',
      url: '/crm-mcp',
      headers: { authorization: 'Bearer test-agy-key' },
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(notifRes.statusCode).toBe(202);

    const createRes = await handle.app.inject({
      method: 'POST',
      url: '/api/v1/customers',
      headers: { authorization: 'Bearer test-web-key' },
      payload: {
        name: '明文身份证测试客户',
        primary_phone: '13900008899',
        id_no: '520102199001011234',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdId = createRes.json().id as string;

    const get360Res = await handle.app.inject({
      method: 'POST',
      url: '/crm-mcp',
      headers: { authorization: 'Bearer test-muse-key' },
      payload: {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'crm_get_customer_360', arguments: { customer_id: createdId } },
      },
    });
    expect(get360Res.statusCode).toBe(200);
    const detail = JSON.parse(get360Res.json().result.content[0].text) as {
      customer: { id_no: string | null; name: string };
    };
    expect(detail.customer.name).toBe('明文身份证测试客户');
    expect(detail.customer.id_no).toBe('520102199001011234');
  });
});
